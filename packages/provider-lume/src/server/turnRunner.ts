import { ConnectError } from "@repo/session-client";
import type { AgentSession, SendOptions, SessionInfo } from "@repo/session-model";
import type { PersistentList, TranscriptView, TurnPart, TurnView } from "@repo/transcript";
import type { MessageId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";

import {
  makeProviderFailure,
  type ProviderSelectionRefusedError,
} from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  buildRuntimeContext,
  buildRuntimeInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";
import type { LumeBackground } from "./background.ts";
import { errorText, lumeCall, lumeProtocolError } from "./errors.ts";
import {
  LUME_T3_STEER,
  lumeOwnInput,
  lumeSendKey,
  lumeTurnOutcome,
  lumeTurnTokenUsage,
  type LumeTurnOutcome,
} from "./projection.ts";
import { type LumeAdded, type LumeInput, lumeInput } from "./message.ts";
import type { LumeRecords } from "./records.ts";
import type { LumeRegistration } from "./registration.ts";
import { lumeCompactFocus } from "./slashCommands.ts";
import { makeLumeHasContext } from "./standingContext.ts";
import {
  type LumeItemContext,
  type LumeRun,
  type LumeSource,
  type LumeTurn,
  type LumeReceipt,
  type LumeSteer,
  type LumeTurnItems,
  lumeRunOf,
  OPENING_INPUT,
} from "./turn.ts";
import type { LumeWaits } from "./waits.ts";

export interface LumeTurnRunnerContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly scope: Scope.Scope;
  /** The app thread the Session was opened for. */
  readonly threadId: ProviderAdapter.ProviderAdapterTurnInput["threadId"];
  readonly eventPermit: Semaphore.Semaphore;
  readonly items: LumeTurnItems;
  /** Takes the runs T3 ended before this session, whose events no T3 run consumes. */
  readonly cutRuns: Set<RunId>;
  readonly records: LumeRecords;
  /** The Session's roster of background Calls, which the thread lists. */
  readonly background: LumeBackground;
  readonly registration: Pick<LumeRegistration, "attachment" | "refreshMcp" | "session" | "valid">;
  readonly waits: Pick<LumeWaits, "apply">;
  /** The message a wake's continuation run carries, stable for the run it adopts. */
  readonly wakeMessageId: (wake: string) => MessageId;
  readonly continuations: LumeContinuations | undefined;
  /** The context window of a model, when the host's catalogue gives it. */
  readonly contextWindow: (model: string) => number | undefined;
  /**
   * Applies what was picked for a fresh Session or a switch back to this one, then reads the
   * host's next-turn model.
   */
  readonly select: (
    input: Pick<ProviderAdapter.ProviderAdapterTurnInput, "modelSelection" | "previousSelection">,
  ) => Effect.Effect<
    string | undefined,
    ProviderAdapter.ProviderAdapterProtocolError | ProviderSelectionRefusedError
  >;
  /** `input`'s picks reached lume, but its message was refused, so T3 never counts them as run. */
  readonly refusedAfterSelect: (
    input: Pick<ProviderAdapter.ProviderAdapterTurnInput, "modelSelection">,
  ) => void;
  /** Whether the host the Session is on takes context beside a prompt. */
  readonly takesContext: Effect.Effect<boolean, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly message: (
    message: ProviderAdapter.ProviderAdapterTurnMessage,
    send: SendOptions,
    added: LumeAdded,
    inlineContextLength?: number,
  ) => Effect.Effect<
    LumeInput,
    ProviderAdapter.ProviderAdapterProtocolError | ProviderSelectionRefusedError
  >;
}

/** A run T3 did not send, by its place in the transcript. */
type LumeWakeSource = Exclude<LumeSource, { kind: "sent" }>;

/** The wake that adopts `source`'s run, before any T3 turn showed the run. */
const firstWakeIdOf = (source: LumeWakeSource) =>
  source.kind === "turn" ? `turn:${source.item}` : `linked:${source.turn}:${source.item}`;

/** Where `run` stands in transcript turn `view`. */
const wakeSourceOf = (view: TurnView, run: LumeRun): LumeWakeSource =>
  run === view
    ? { kind: "turn", item: view.item }
    : { kind: "linked", turn: view.item, item: run.item };

/** Every run of transcript turn `view`: its own, then those linked to it. */
const runsOf = (view: TurnView): ReadonlyArray<LumeRun> => [view, ...view.linked];

/** The runs `cut`'s turn had in `view`: the one it showed, then those linked after it. */
const cutRunsOf = (
  cut: ProviderAdapter.ProviderAdapterCutTurn,
  view: TurnView,
): ReadonlyArray<LumeRun> => {
  const runs = runsOf(view);
  const at = runs.findIndex(
    (run) =>
      run.item === cut.providerTurn.nativeTurnRef?.nativeId ||
      (run === view && view.key === lumeSendKey(cut.attemptId, cut.messageId)),
  );
  return at === -1 ? [] : runs.slice(at);
};

/** A run a T3 turn adopts instead of sending its message, and how it ended if there is no more. */
interface LumeAdoption {
  readonly source: LumeSource;
  readonly outcome?: LumeTurnOutcome;
}

/** Run states whose run started: a wake shows them. */
const STARTED: ReadonlySet<LumeRun["state"]> = new Set(["running", "done", "failed"]);

/** How often a request lume could not take, or a run it holds, is looked at again. */
const RECHECK = "1 second";

/** How long an ended run's turn stays open for the answer to a steer, which T3 takes only then. */
const LATE_RECEIPT = "5 seconds";
/** The reason lume shows for what a Stop ended. */
const STOPPED = "Stopped from T3 Code.";
/** How many times in a row lume says it holds a run before its turn stops waiting for it. */
const HELD_ANSWERS = 30;
/** How long a turn that goes on with a run waits for the Session's history, which has the run. */
const HISTORY_TIMEOUT = "30 seconds";

/** Whether lume will not resume the run it holds by itself: it says why, or it already tried. */
const needsPerson = (info: SessionInfo) =>
  info.heldReason !== undefined || info.heldProgress === false;

type LumeSubmission = Pick<Awaited<ReturnType<AgentSession["send"]>>, "key" | "accepted">;

/** Why a message did not start its turn, and whether sending it again can deliver it twice. */
const unsentMessage = (receipt: { readonly status: string; readonly reason: string }) => {
  if (receipt.status === "refused") return `lume session.send failed: ${receipt.reason}`;
  if (receipt.status === "absent")
    return `lume has no record of this message (${receipt.reason}); send it again.`;
  return `lume did not confirm this message (${receipt.reason}) and the receipt could not be verified; check the thread before sending it again.`;
};

const terminalItemStatus = (status: LumeTurnOutcome["status"]) =>
  status === "completed" ? "completed" : status === "failed" ? "failed" : "interrupted";

/** Where the runner offers wakes; T3's continuation service in production. */
export interface LumeContinuations {
  readonly offer: (
    request: ProviderContinuationRequests.ProviderContinuationRequest,
  ) => Effect.Effect<void>;
}

/**
 * Runs T3's turns on lume and projects each one's run onto T3's items. A run T3 did not send is
 * a wake, offered as a continuation that adopts it; a turn whose run released Calls stays open in
 * T3 until they settle.
 */
export function makeLumeTurnRunner(context: LumeTurnRunnerContext) {
  const { driver, idAllocator, emit, items, records, registration, background } = context;
  let active: LumeTurn | undefined;
  /** The T3 turn this session started last. A run consumer follows the thread from the first on. */
  let latest: LumeTurn | undefined;
  let turns: PersistentList<TurnView> | undefined;
  /** Inputs a T3 turn owns. A send that failed before its run appeared can still arrive as a wake. */
  const sent = new Set<string>();
  const unconfirmedBeforeCatchUp = new Set<string>();
  /** Every run offered as a wake, by its wake id, so none is offered twice. */
  const offered = new Set<string>();
  /** Whether T3 refused a wake because the thread was on another provider. */
  let heldAway = false;
  /** The wakes offered and not yet adopted, by the continuation message that adopts them. */
  const wakes = new Map<MessageId, { readonly id: string; readonly source: LumeSource }>();
  const failedWakes = new Map<string, LumeSource>();
  /**
   * The runs an ended T3 turn showed, by run item, with the last such turn's attempt: what it
   * showed when this session ran it, and what T3 stored of it when it was cut off earlier.
   */
  const shownBefore = new Map<
    string,
    {
      readonly attemptId: RunAttemptId | null;
      readonly shown?: LumeTurn["shown"];
      readonly items?: ReadonlyArray<OrchestrationV2TurnItem>;
    }
  >();
  /** The turns T3 ended before this session, whose runs or released Calls lume may have run on. */
  let cutTurns: ReadonlyArray<ProviderAdapter.ProviderAdapterCutTurn> = [];
  /** When the newest run T3 stored started, on lume's clock; undefined when it stored none. */
  let storedThrough: string | undefined;
  /** The run T3 is to start to go on with the last of them, so that run is not offered. */
  let restartRunId: RunId | undefined;
  /** Done once the Session's history was projected. */
  let caughtUp = Deferred.makeUnsafe<void>();
  /** Ended T3 turns whose released Calls still run, by the transcript turn they show. */
  const lingering = new Map<string, Set<LumeTurn>>();
  /** The warning of skipped MCP servers the thread last showed; said again when it changes. */
  let shownMcpNotice: string | undefined;
  const lumeHasContext = makeLumeHasContext();

  /** Keeps showing the released Calls of an ended `turn` of transcript turn `item`. */
  const linger = (item: string, turn: LumeTurn) => {
    lingering.set(item, (lingering.get(item) ?? new Set()).add(turn));
  };

  const providerTurnIdOf = (key: string) =>
    idAllocator.derive.providerTurn({
      driver,
      nativeTurnId: `${context.instanceId}:${registration.attachment?.sessionId ?? "none"}:${key}`,
    });

  /**
   * Tells T3 what became of `turn`'s steers while it still listens: it sends one left pending again
   * once the turn ended, which would deliver it twice if lume has it.
   */
  const settleSteers = Effect.fnUntraced(function* (turn: LumeTurn, waits: boolean) {
    const steers = [...(turn.steers ?? [])];
    turn.steers = undefined;
    if (waits)
      yield* Effect.forEach(steers, ({ receipt }) => Deferred.await(receipt), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.timeoutOption(LATE_RECEIPT));
    for (const { args, receipt } of steers) {
      yield* Deferred.succeed(receipt, { status: "unknown", reason: "the turn ended first" });
      const status = steerStatus(yield* Deferred.await(receipt));
      if (status !== undefined) yield* emit(steerUpdate(args, status));
    }
  });

  const finish = Effect.fnUntraced(function* (
    turn: LumeTurn,
    /** `promptDropped` says lume does not have the turn's message, so T3 delivers it again. */
    outcome: LumeTurnOutcome & { readonly promptDropped?: true },
    disposition: "reusable" | "broken" = "reusable",
    view?: TranscriptView,
  ) {
    if (active !== turn) return;
    const waits =
      disposition === "reusable" && (outcome.status === "completed" || outcome.status === "failed");
    yield* settleSteers(turn, waits);
    active = undefined;
    const completedAt = yield* DateTime.now;
    if (disposition === "broken") yield* items.abandon(turn, terminalItemStatus(outcome.status));
    else yield* items.settle(turn, terminalItemStatus(outcome.status));
    const item = turnItemOf(turn);
    if (turn.background.size > 0 && item !== undefined) linger(item, turn);
    const failureItemOrdinal = turn.nextOrdinal++;
    const main = turn.view && registration.attachment?.usage(turn.view.item);
    const usage = main?.usage ?? turn.view?.usage;
    const measured = view?.context;
    const maxTokens = measured && context.contextWindow(measured.model);
    const contextUsage = measured && {
      usedTokens: measured.inputTokens,
      ...(maxTokens === undefined ? {} : { maxTokens }),
    };
    turn.providerTurn = {
      ...turn.providerTurn,
      status: outcome.status,
      completedAt: turn.recordedTiming?.end ?? completedAt,
      ...(usage === undefined
        ? {}
        : {
            turnTokenUsage: lumeTurnTokenUsage({
              usage,
              models: main?.models ?? (turn.providerTurn.model ? [turn.providerTurn.model] : []),
              complete:
                main?.complete === true &&
                outcome.status === "completed" &&
                turn.view?.state === "done" &&
                !turn.view.degraded,
            }),
          }),
      ...(contextUsage === undefined
        ? {}
        : { tokenUsage: { ...contextUsage, updatedAt: DateTime.formatIso(completedAt) } }),
    };
    yield* emit({
      type: "provider_turn.updated",
      driver,
      threadId: turn.input.threadId,
      providerTurn: turn.providerTurn,
    });
    yield* records.updateThread({
      status: disposition === "broken" ? "error" : "idle",
      ...(contextUsage === undefined ? {} : { contextUsage }),
    });
    yield* records.updateSession(
      disposition === "broken" ? "error" : "ready",
      outcome.status === "failed" && disposition === "broken" ? outcome.message : null,
    );
    const terminal = {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerTurn.providerThreadId,
      providerTurnId: turn.providerTurn.id,
      runOrdinal: turn.input.runOrdinal,
      threadDisposition: disposition,
      ...(outcome.promptDropped === undefined ? {} : { promptDropped: outcome.promptDropped }),
      ...(disposition === "reusable" && records.pendingBackgroundWork()
        ? { childTurnsContinue: true as const }
        : {}),
    } as const;
    yield* emit(
      outcome.status === "failed"
        ? {
            ...terminal,
            status: "failed",
            failure: makeProviderFailure({
              class: disposition === "broken" ? "transport_error" : outcome.failureClass,
              message: outcome.message,
              ...(outcome.code === undefined ? {} : { code: outcome.code }),
              ...(outcome.resetAt === undefined ? {} : { resetAt: outcome.resetAt }),
            }),
            failureItemOrdinal,
          }
        : { ...terminal, status: outcome.status, failure: null },
    );
    yield* Deferred.succeed(turn.done, undefined);
  });

  /** The transcript turn a T3 turn's run belongs to, once known. */
  const turnItemOf = (turn: LumeTurn) =>
    turn.source.kind === "sent"
      ? turn.view?.item
      : turn.source.kind === "turn"
        ? turn.source.item
        : turn.source.turn;

  const offer = Effect.fnUntraced(function* (id: string, source: LumeSource) {
    if (offered.has(id)) return;
    offered.add(id);
    const thread = records.thread;
    if (!thread?.appThreadId || !context.continuations) return;
    const messageId = context.wakeMessageId(id);
    const wake = { id, source };
    wakes.set(messageId, wake);
    yield* context.continuations.offer({
      threadId: thread.appThreadId,
      providerThreadId: thread.id,
      driver,
      detail: null,
      messageId,
      dispatchIfCurrent: (dispatch, thread) =>
        Effect.suspend(() => {
          if (wakes.get(messageId) !== wake) return Effect.succeedNone;
          if (thread === undefined || thread.providerInstanceId === context.instanceId)
            return Effect.asSome(dispatch);
          // It would start a turn on the other provider: it is offered once the thread is back.
          wakes.delete(messageId);
          offered.delete(id);
          heldAway = true;
          return Effect.succeedNone;
        }),
      clearIfCurrent: (retry) =>
        Effect.sync(() => {
          if (wakes.get(messageId) !== wake) return;
          wakes.delete(messageId);
          if (retry) failedWakes.set(id, source);
        }),
    });
  });

  /**
   * The wake that adopts `source`'s run now. T3 takes each continuation message once, so a run
   * that goes on after a T3 turn showed it needs one of its own.
   */
  const wakeIdOf = (source: LumeWakeSource) => {
    const before = shownBefore.get(source.item);
    return before === undefined
      ? firstWakeIdOf(source)
      : `${firstWakeIdOf(source)}:after:${before.attemptId}`;
  };

  /**
   * Ends a turn whose run lume holds. The run may still resume, by a person or by lume itself, so
   * it stops being this turn's: what it does then is offered as a continuation.
   */
  const endHeld = Effect.fnUntraced(function* (turn: LumeTurn, item: string) {
    shownBefore.set(item, { attemptId: turn.providerTurn.runAttemptId, shown: turn.shown });
    if (turn.source.kind === "sent") sent.delete(turn.source.key);
    yield* finish(turn, {
      status: "failed",
      message:
        "lume holds this run for recovery. Your next message cancels it; another lume client can resume it.",
      failureClass: "provider_error",
    });
  });

  /**
   * Keeps the turn of a run lume holds open while lume may resume it by itself: a host that
   * restarted holds each run it interrupted and moments later resumes it. Whether a host does so
   * is its own setting, which it does not tell, so a run held for longer ends its turn too.
   */
  const awaitRecovery = Effect.fnUntraced(function* (turn: LumeTurn, item: string) {
    const hold = turn.hold;
    const waiting = () => active === turn && turn.hold === hold && turn.stop === undefined;
    for (let answers = 0; answers < HELD_ANSWERS;) {
      const info = yield* lumeCall("session.info", async () =>
        (await registration.session()).info(),
      ).pipe(Effect.option);
      if (!waiting()) return;
      // A host that is still starting answers nothing, which uses up none of the wait.
      if (info._tag === "Some") {
        if (needsPerson(info.value)) break;
        answers += 1;
      }
      yield* Effect.sleep(RECHECK);
    }
    yield* Effect.suspend(() => (waiting() ? endHeld(turn, item) : Effect.void)).pipe(
      context.eventPermit.withPermits(1),
    );
  });

  /** Brings `turn` up to `run`, and ends it once the run ended. */
  const follow = Effect.fnUntraced(function* (
    turn: LumeTurn,
    run: LumeRun,
    view: TranscriptView | undefined,
  ) {
    if (
      turn.view === undefined ||
      (view?.model !== undefined && view.model.model !== turn.providerTurn.model)
    ) {
      turn.providerTurn = {
        ...turn.providerTurn,
        nativeTurnRef: items.nativeRef(run.item),
        ...(view?.model === undefined ? {} : { model: view.model.model }),
      };
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId: turn.input.threadId,
        providerTurn: turn.providerTurn,
      });
    }
    if (
      turn.view === undefined &&
      turn.source.kind === "turn" &&
      "input" in run &&
      !lumeOwnInput(run.key) &&
      !turn.shown.has(OPENING_INPUT)
    ) {
      turn.shown.set(OPENING_INPUT, run.input);
      yield* items.input(turn, run);
    }
    yield* items.project(turn, run);
    if (run.state === "held") {
      if (turn.hold !== undefined) return;
      turn.hold = {};
      yield* records.updateSession("waiting");
      // An abort does not reach a run once lume holds it, so a Stop is asked again.
      if (turn.stop !== undefined) yield* stop(turn, isCompaction(turn));
      else yield* awaitRecovery(turn, run.item).pipe(Effect.forkIn(context.scope));
      return;
    }
    turn.hold = undefined;
    const outcome = lumeTurnOutcome(run);
    if (outcome) yield* finish(turn, outcome, "reusable", view);
  });

  /** Reprojects the released Calls of ended turns that show `view`, and forgets settled ones. */
  const projectLingering = Effect.fnUntraced(function* (view: TurnView) {
    const ended = lingering.get(view.item);
    if (!ended) return;
    for (const turn of ended) {
      const run = lumeRunOf(turn.source, view);
      if (run !== undefined) yield* items.project(turn, run);
      if (turn.background.size === 0) ended.delete(turn);
    }
    if (ended.size === 0) {
      lingering.delete(view.item);
      yield* records.updateThread({});
    }
  });

  /** The T3 turn showing a run of transcript turn `view`: the active one, else an ended one. */
  const placeOf = (view: TurnView) => {
    if (active !== undefined && lumeRunOf(active.source, view) !== undefined) return active;
    return [...(lingering.get(view.item) ?? [])][0];
  };

  /** A turn T3 ended before this session, to show one of its runs in, under the ids it had. */
  const lateTurn = (
    cut: ProviderAdapter.ProviderAdapterCutTurn,
    source: LumeWakeSource,
  ): LumeTurn => {
    const { providerTurn } = cut;
    const started = cut.items.flatMap(({ nativeItemRef, startedAt }) =>
      nativeItemRef?.nativeId == null || startedAt === null
        ? []
        : [[nativeItemRef.nativeId, startedAt] as const],
    );
    return {
      input: cut,
      // T3 Code named the items of a wake after its run at first, not after its message.
      key:
        providerTurnIdOf(firstWakeIdOf(source)) === providerTurn.id
          ? firstWakeIdOf(source)
          : cut.messageId,
      place: {
        threadId: cut.threadId,
        runId: cut.runId,
        rootNodeId: cut.rootNodeId,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
      },
      source,
      done: Deferred.makeUnsafe<void>(),
      ordinals: new Map(),
      started: new Map(started),
      shown: new Map(),
      open: new Map(),
      background: new Map(),
      view: undefined,
      hold: undefined,
      stop: undefined,
      steers: undefined,
      providerTurn,
      nextOrdinal: providerTurn.ordinal * 100 + cut.items.length + 1,
    };
  };

  /**
   * Shows what the runs of cut turns in `view` did after T3 ended those turns, once they ended:
   * on the turn that started them. One still running is adopted by a new turn instead.
   */
  const showCut = Effect.fnUntraced(function* (view: TurnView) {
    for (const cut of cutTurns) {
      const [own, ...linked] = cutRunsOf(cut, view);
      if (own === undefined) continue;
      context.cutRuns.add(cut.runId);
      shownBefore.set(own.item, { attemptId: cut.attemptId, items: cut.items });
      for (const run of [own, ...linked.filter(({ item }) => !shownBefore.has(item))]) {
        const outcome = lumeTurnOutcome(run);
        if (outcome === undefined) continue;
        if (run !== own) shownBefore.set(run.item, { attemptId: cut.attemptId });
        const turn = lateTurn(cut, wakeSourceOf(view, run));
        items.passOver(turn, run, cut.items);
        yield* items.project(turn, run);
        yield* items.settle(turn, terminalItemStatus(outcome.status));
        if (turn.background.size > 0) linger(view.item, turn);
      }
    }
  });

  /** The run of the last cut turn in `view` that a restart continuation goes on with. */
  const restartedRunIn = (view: TurnView) => {
    const cut = cutTurns.at(-1);
    const runs = cut === undefined ? [] : cutRunsOf(cut, view);
    return runs.find((run) => lumeTurnOutcome(run) === undefined) ?? runs[0];
  };

  /**
   * Whether `run` of `view` ended while T3 was closed and T3 stored no turn for it. What T3 sent
   * itself is a cut turn's, or adopted by its key.
   */
  const missed = (view: TurnView, run: LumeRun) =>
    storedThrough !== undefined &&
    (run.startedAt ?? "") > storedThrough &&
    !shownBefore.has(run.item) &&
    !(run === view && lumeOwnInput(view.key));

  /**
   * Offers the runs of `view` no T3 turn shows that started, as wakes: running ones, and ones
   * that started and ended while the link was down or T3 was closed. Other runs that had ended
   * before the first projection are history, which `history` marks offered instead.
   */
  const offerWakes = Effect.fnUntraced(function* (view: TurnView, history: boolean) {
    const shown = (run: LumeRun) => active !== undefined && lumeRunOf(active.source, view) === run;
    for (const run of runsOf(view)) {
      if (run === view && sent.has(view.key)) continue;
      const source = wakeSourceOf(view, run);
      const id = wakeIdOf(source);
      const outcome = lumeTurnOutcome(run);
      const late = run === view && unconfirmedBeforeCatchUp.has(view.key);
      if (history && !late && outcome !== undefined && !missed(view, run)) offered.add(id);
      if (!STARTED.has(run.state) || shown(run)) continue;
      if (restartRunId !== undefined && run === restartedRunIn(view)) continue;
      // The next message cancels a held run, which leaves nothing more to show.
      if (shownBefore.has(run.item) && outcome?.status === "interrupted") continue;
      yield* offer(id, source);
    }
  });

  /** The run whose wake `messageId` carries: T3 may have kept that message over a restart. */
  const wakeOf = (messageId: MessageId): LumeAdoption | undefined => {
    const wake = wakes.get(messageId);
    if (wake !== undefined) return wake;
    for (const view of turns ?? [])
      for (const run of runsOf(view)) {
        const source = wakeSourceOf(view, run);
        if (STARTED.has(run.state) && context.wakeMessageId(wakeIdOf(source)) === messageId)
          return { source };
      }
    return undefined;
  };

  /**
   * What became in lume of the last turn T3 cut off, which a restart continuation adopts instead
   * of sending its message behind it; undefined when lume never had that turn's message. It fails
   * while lume cannot be asked, so nothing is sent twice.
   */
  const adoptRestarted = Effect.fnUntraced(function* () {
    const cut = cutTurns.at(-1);
    if (cut === undefined) return undefined;
    for (const view of turns ?? []) {
      const run = restartedRunIn(view);
      if (run === undefined) continue;
      const outcome = lumeTurnOutcome(run);
      // T3 stops and withdraws an input of its own by its key.
      const source: LumeSource =
        run === view && lumeOwnInput(view.key)
          ? { kind: "sent", key: view.key }
          : wakeSourceOf(view, run);
      return { source, ...(outcome === undefined ? {} : { outcome }) } satisfies LumeAdoption;
    }
    const sendKey = lumeSendKey(cut.attemptId, cut.messageId);
    const nativeId = cut.providerTurn.nativeTurnRef?.nativeId;
    const inbox = yield* lumeCall("session.inbox", async () =>
      (await registration.session()).inbox(),
    );
    const item = inbox.find(({ id, key }) => id === nativeId || key === sendKey);
    if (item === undefined) return undefined;
    return {
      source: { kind: "sent", key: item.key },
      // Its turn is older than the history the watch has, so it ended.
      ...(item.status === "pending" ? {} : { outcome: { status: "completed" as const } }),
    } satisfies LumeAdoption;
  });

  /** Whether a T3 turn shows `run` of transcript turn `view`, and so places its waits itself. */
  const shows = (view: TurnView, run: LumeRun) =>
    [...(active === undefined ? [] : [active]), ...(lingering.get(view.item) ?? [])].some(
      (turn) => lumeRunOf(turn.source, view) === run,
    );

  /** The parts of every run of `view` that changed since `before`, with their run. */
  function* changedParts(
    before: TurnView | undefined,
    view: TurnView,
  ): Generator<readonly [LumeRun, TurnPart]> {
    const runs = (turn: TurnView) => [turn, ...turn.linked];
    const previous = before === undefined ? [] : runs(before);
    for (const [at, run] of runs(view).entries()) {
      const prior = previous[at];
      if (prior === run) continue;
      const changed =
        prior === undefined || prior.item !== run.item
          ? Array.from({ length: run.parts.length }, (_, index) => index)
          : run.parts.changes(prior.parts);
      for (const index of changed) {
        const part = run.parts.at(index);
        if (part !== undefined) yield [run, part];
      }
    }
  }

  /**
   * Projects a changed transcript: the active turn and the released Calls of ended ones, the
   * questions any run asks, and the runs no T3 turn shows, as wakes. The first projection is of the
   * caught-up history.
   */
  const project = Effect.fnUntraced(function* (view: TranscriptView) {
    const previous = turns;
    turns = view.turns;
    if (previous === undefined)
      for (const turnView of view.turns)
        for (const { item, startedAt } of runsOf(turnView))
          if (shownBefore.has(item) && (startedAt ?? "") > (storedThrough ?? ""))
            storedThrough = startedAt;
    const changed =
      previous === undefined
        ? Array.from({ length: view.turns.length }, (_, index) => index)
        : view.turns.changes(previous);
    let roster = false;
    for (const index of changed) {
      const turnView = view.turns.at(index);
      if (turnView === undefined) continue;
      const before = previous?.at(index);
      // A run no T3 turn shows has its waits placed here; a shown run places them in order.
      for (const [run, part] of changedParts(
        before?.item === turnView.item ? before : undefined,
        turnView,
      )) {
        if (part.kind === "tool") roster = background.update(part) || roster;
        if (part.kind === "wait" && !shows(turnView, run))
          yield* context.waits.apply(part, {
            threadId: records.thread?.appThreadId ?? active?.input.threadId ?? context.threadId,
            turn: placeOf(turnView),
          });
      }
      yield* projectLingering(turnView);
      const turn = active;
      const run = turn === undefined ? undefined : lumeRunOf(turn.source, turnView);
      if (turn !== undefined && run !== undefined) yield* follow(turn, run, view);
      if (previous === undefined) yield* showCut(turnView);
      yield* offerWakes(turnView, previous === undefined);
    }
    if (previous === undefined) {
      unconfirmedBeforeCatchUp.clear();
      yield* Deferred.succeed(caughtUp, undefined);
    }
    // The Session's own status while a turn runs: `waiting` while its run awaits a wait.
    if (active !== undefined && (view.status === "running" || view.status === "waiting"))
      yield* records.updateSession(active.hold === undefined ? view.status : "waiting");
    // An idle Session waits on nothing, so no awaited Call it lists still runs.
    if (view.status === "idle") roster = background.idle() || roster;
    // What T3 stored can list work that ended without it.
    if (previous === undefined && (records.thread?.pendingBackgroundTasks?.length ?? 0) > 0)
      roster = true;
    if (roster) yield* records.updateThread({});
  });

  /** The run `source` names in the transcript as it stands now. */
  const currentRun = (source: LumeSource) => {
    const view = registration.attachment?.watch.view;
    if (view === undefined) return undefined;
    for (const turnView of view.turns) {
      const run = lumeRunOf(source, turnView);
      if (run !== undefined) return { run, view };
    }
    return undefined;
  };

  const untilCaughtUp = Effect.suspend(() => Deferred.await(caughtUp)).pipe(
    Effect.timeoutOrElse({
      duration: HISTORY_TIMEOUT,
      orElse: () =>
        lumeProtocolError("lume did not show this session in time to go on with its run."),
    }),
  );

  /**
   * What T3 says of itself in a context: nothing while the Session's model has the same text from
   * an earlier message. History that cannot be read says it again.
   */
  const standingFor = Effect.fnUntraced(function* ({
    runtimePolicy,
    appThread,
  }: LumeTurn["input"]) {
    const text = buildRuntimeContext({
      pullRequestLinking: appThread.captain == null,
      harness: "lume",
      model: records.session.model ?? undefined,
      runtimePolicy,
    });
    const has = yield* untilCaughtUp.pipe(
      Effect.andThen(
        lumeCall("session.page", async () => {
          const session = await registration.session();
          const watch = registration.attachment?.watch;
          return watch !== undefined && (await lumeHasContext(session, watch, text));
        }),
      ),
      Effect.orElseSucceed(() => false),
    );
    return has ? "" : text;
  });

  /** Shows which servers lume left out, once until that changes. */
  const showMcpNotice = Effect.fnUntraced(function* (turn: LumeTurn, notice: string | undefined) {
    if (notice === shownMcpNotice) return;
    shownMcpNotice = notice;
    if (notice !== undefined) yield* items.warn(turn, "mcp-servers", notice);
  });

  /**
   * Starts a T3 turn. A continuation turn adopts the wake its message names, and a restart
   * continuation the run of the turn T3 cut off, and shows that run; any other sends its message,
   * first cancelling a run the Session holds, which would otherwise keep the input from running.
   */
  const start = Effect.fn("LumeTurnRunner.start")(function* (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
  ) {
    if (!registration.valid(turnInput.providerThread))
      return yield* lumeProtocolError("This lume thread is not attached to this session");
    if (active)
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: "lume already has an active turn; queue through the orchestrator",
        reason: "previous_turn_active",
      });
    if (turnInput.runtimePolicy.interactionMode === "plan")
      return yield* lumeProtocolError("lume does not support dedicated Plan mode");
    if (turnInput.modelSelection.instanceId !== context.instanceId)
      return yield* lumeProtocolError("This model selection belongs to another lume instance");
    const continuation =
      turnInput.message.createdBy === "agent" && turnInput.message.creationSource === "provider";
    // T3 leaves the source out when the message says what else it lost, but not from the load.
    const restarts =
      turnInput.restartContinuationOfRunId !== undefined || turnInput.runId === restartRunId;
    if (continuation || restarts) yield* untilCaughtUp;
    const adopted = continuation
      ? wakeOf(turnInput.message.messageId)
      : restarts
        ? yield* adoptRestarted()
        : undefined;
    wakes.delete(turnInput.message.messageId);
    const sendKey = lumeSendKey(turnInput.attemptId, turnInput.message.messageId);
    let input: LumeInput | undefined;
    let model: string | undefined;
    let mcpNotice: string | undefined;
    const focus = lumeCompactFocus(turnInput.message);
    if (!continuation && adopted === undefined) {
      mcpNotice = yield* registration.refreshMcp(turnInput.appThread);
      // A role picked with this message decides which skills it can name.
      model = yield* context.select(turnInput);
      if (model !== undefined) records.setModel(model);
      if (focus === undefined) {
        let added: LumeAdded;
        if (yield* context.takesContext) {
          added = { context: yield* standingFor(turnInput) };
        } else
          added = {
            inline: buildRuntimeInstructions({
              pullRequestLinking: turnInput.appThread.captain == null,
              harness: "lume",
              runtimePolicy: turnInput.runtimePolicy,
              model: records.session.model ?? undefined,
            }),
          };
        // Stop ends a lume run. Like Copilot, continue in the same session with a prompt
        // rather than replaying the interrupted request or adding a user row in T3.
        input = turnInput.resume
          ? lumeInput(
              yield* randomUuidV4,
              [{ type: "text", text: "Continue where you left off." }],
              added,
            )
          : yield* context
              .message(turnInput.message, { key: sendKey }, added, turnInput.inlineContextLength)
              .pipe(
                Effect.tapError(() => Effect.sync(() => context.refusedAfterSelect(turnInput))),
              );
      }
    }
    const done = yield* Deferred.make<void>();
    const recorded = continuation && adopted ? currentRun(adopted.source)?.run : undefined;
    const recordedStart = DateTime.make(recorded?.startedAt ?? "");
    const recordedEnd = DateTime.make(recorded?.endedAt ?? "");
    const recordedTiming =
      recorded !== undefined &&
      lumeTurnOutcome(recorded) !== undefined &&
      !shownBefore.has(recorded.item) &&
      recordedStart._tag === "Some" &&
      recordedEnd._tag === "Some" &&
      DateTime.isLessThanOrEqualTo(recordedStart.value, recordedEnd.value)
        ? { start: recordedStart.value, end: recordedEnd.value }
        : undefined;
    const startedAt = recordedTiming?.start ?? (yield* DateTime.now);
    const key = turnInput.message.messageId;
    const providerTurnId = providerTurnIdOf(key);
    const turn: LumeTurn = {
      input: turnInput,
      key,
      place: {
        threadId: turnInput.threadId,
        runId: turnInput.runId,
        rootNodeId: turnInput.rootNodeId,
        providerThreadId: turnInput.providerThread.id,
        providerTurnId,
      },
      source: adopted?.source ?? { kind: "sent", key: sendKey, compact: focus !== undefined },
      ...(recordedTiming === undefined ? {} : { recordedTiming }),
      done,
      ordinals: new Map(),
      started: new Map(),
      shown: new Map(),
      open: new Map(),
      background: new Map(),
      view: undefined,
      hold: undefined,
      stop: undefined,
      steers: new Set(),
      providerTurn: {
        id: providerTurnId,
        providerThreadId: turnInput.providerThread.id,
        nodeId: turnInput.rootNodeId,
        runAttemptId: turnInput.attemptId,
        nativeTurnRef: null,
        ordinal: turnInput.providerTurnOrdinal,
        status: "running",
        startedAt,
        completedAt: null,
        ...(model === undefined ? {} : { model }),
      },
      nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
    };
    const { source } = turn;
    if (source.kind === "sent") sent.add(source.key);
    else offered.add(wakeIdOf(source));
    const sends = yield* Effect.gen(function* () {
      records.setThread(turnInput.providerThread);
      active = turn;
      latest = turn;
      if (restarts) restartRunId = undefined;
      if (heldAway) {
        heldAway = false;
        for (const view of turns ?? []) yield* offerWakes(view, false);
      }
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId: turnInput.threadId,
        providerTurn: turn.providerTurn,
      });
      yield* records.updateThread({
        status: "active",
        firstRunOrdinal: turnInput.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
        lastRunOrdinal: turnInput.runOrdinal,
      });
      if (input !== undefined) yield* showMcpNotice(turn, mcpNotice);
      // A continuation shows its run as it stands, and so does a message lume had before T3
      // crashed; a continuation whose wake is gone has nothing to show.
      const found = currentRun(source);
      yield* records.updateSession(found?.view.status === "waiting" ? "waiting" : "running");
      if (adopted?.outcome !== undefined) yield* finish(turn, adopted.outcome);
      else if (found !== undefined) {
        // A run that went on after its turn ended goes on from what that turn showed.
        const before = shownBefore.get(found.run.item);
        for (const [part, shown] of before?.shown ?? []) turn.shown.set(part, shown);
        items.passOver(turn, found.run, before?.items ?? []);
        yield* follow(turn, found.run, found.view);
      } else if (continuation) yield* finish(turn, { status: "completed" });
      else return adopted === undefined;
      return false;
    }).pipe(context.eventPermit.withPermits(1));
    if (!sends) return;
    const message = input;

    const failSend = Effect.fn("LumeTurnRunner.failSend")(function* (
      message: string,
      promptDropped: boolean,
    ) {
      // A matching transcript already proves admission. Otherwise stop claiming the key:
      // a late admission must surface as a continuation, without repeating T3's user row.
      if (active !== turn || turn.view !== undefined) return;
      sent.delete(sendKey);
      if (turns === undefined) unconfirmedBeforeCatchUp.add(sendKey);
      yield* finish(turn, {
        status: "failed",
        message,
        failureClass: "provider_error",
        ...(promptDropped ? { promptDropped } : {}),
      });
    }, context.eventPermit.withPermits(1));
    const ready = yield* lumeCall("session.send", async () => {
      const session = await registration.session();
      // Only a new message can dismiss held work. Resume must not cancel a different run.
      if (turnInput.resume || turnInput.manualContinuationOfRunId !== undefined) {
        if ((await session.info()).status === "held")
          throw new Error("Recover the held run in lume first. Sending a new message cancels it.");
      } else if (message !== undefined) await cancelHeld(session);
      return session;
    }).pipe(
      // Nothing was sent yet.
      Effect.tapError((error) => failSend(error.detail, true)),
      Effect.option,
    );
    if (ready._tag === "None") return;
    const session = ready.value;
    yield* (turnInput.onPromptOffer ?? Effect.void).pipe(
      Effect.tapError(() => failSend("T3 Code could not record this message's delivery.", true)),
    );
    if (message === undefined) {
      // It resolves with the compaction's result, whose turn the transcript shows meanwhile.
      yield* lumeCall("session.compact", () =>
        session.compact({ key: sendKey, ...(focus ? { focus } : {}) }),
      ).pipe(
        Effect.flatMap(({ status }) =>
          status === "unsupported"
            ? failSend("This lume session cannot compact its context.", true)
            : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.promise(() => lookUpReceipt(sendKey)).pipe(
            Effect.flatMap((receipt) =>
              receipt.status === "admitted"
                ? Effect.void
                : failSend(error.detail, receipt.status === "absent"),
            ),
          ),
        ),
        Effect.forkIn(context.scope),
      );
      return;
    }
    const submitted = yield* lumeCall("session.send", async () =>
      session.send(message, { key: sendKey }),
    ).pipe(
      Effect.tapError((error) => failSend(error.detail, true)),
      Effect.option,
    );
    if (submitted._tag === "None") return;
    // Admission resolves once lume took the input; the turn's transcript changes arrive meanwhile.
    yield* Effect.promise(() => receiptOf(submitted.value)).pipe(
      Effect.flatMap((receipt) =>
        receipt.status === "admitted"
          ? Effect.void
          : failSend(unsentMessage(receipt), receipt.status !== "unknown"),
      ),
      Effect.forkIn(context.scope),
    );
  });

  const steerDeclined = (args: ProviderAdapter.ProviderAdapterSteerInput) =>
    new ProviderAdapter.ProviderAdapterSteerDeclinedError({
      driver,
      providerThreadId: args.providerThread.id,
      providerTurnId: args.providerTurnId,
    });

  const steerUpdate = (
    { threadId, runId, message }: ProviderAdapter.ProviderAdapterSteerInput,
    status: "pending" | "completed" | "cancelled",
  ) =>
    ({
      type: "steer.updated",
      driver,
      threadId,
      runId,
      messageId: message.messageId,
      status,
    }) as const;

  /** What T3 shows for a receipt. It sends a steer lume does not have itself, so none for that. */
  const steerStatus = ({ status }: LumeReceipt) =>
    status === "admitted" ? "completed" : status === "unknown" ? "cancelled" : undefined;

  /** The turn `args` steers, unless it ended or was stopped: a message then would run anew. */
  const steered = Effect.fnUntraced(function* (args: ProviderAdapter.ProviderAdapterSteerInput) {
    if (active?.providerTurn.id !== args.providerTurnId || active.stop !== undefined)
      return yield* steerDeclined(args);
    const { steers } = active;
    if (steers === undefined) return yield* steerDeclined(args);
    return { turn: active, steers };
  });

  /**
   * Makes `args`' message ready to join the running turn, and gives the Session what changed of the
   * thread's MCP servers. T3 changes neither the thread's project nor its own tool choices while a
   * turn runs, so the turn's thread stands. The waits for lume's answers end with the turn, since
   * the next one waits behind them.
   */
  const prepareSteer = Effect.fn("LumeTurnRunner.prepareSteer")(function* (
    args: ProviderAdapter.ProviderAdapterSteerInput,
  ) {
    if (!registration.valid(args.providerThread))
      return yield* lumeProtocolError("This lume thread is not loaded");
    const { done, input } = (yield* steered(args)).turn;
    return yield* Effect.gen(function* () {
      const key = `${LUME_T3_STEER}${yield* randomUuidV4}`;
      // Nothing was sent yet, so without lume T3 can queue it.
      const added = (yield* context.takesContext.pipe(Effect.mapError(() => steerDeclined(args))))
        ? { context: yield* standingFor(input) }
        : { inline: undefined };
      const message = yield* context.message(args.message, { key, delivery: "steer" }, added);
      yield* emit(steerUpdate(args, "pending")).pipe(context.eventPermit.withPermits(1));
      const mcpNotice = yield* registration
        .refreshMcp(input.appThread)
        .pipe(Effect.mapError(() => steerDeclined(args)));
      return { key, message, mcpNotice };
    }).pipe(Effect.raceFirst(Deferred.await(done).pipe(Effect.andThen(steerDeclined(args)))));
  });

  /**
   * Sends a prepared message into the running turn. Resolves with the wait for lume's answer: a
   * steer lume took joins the run at its next boundary, or opens the next turn; one it does not
   * have is declined, which has T3 queue it as the next message.
   */
  const steer = Effect.fn("LumeTurnRunner.steer")(function* (
    args: ProviderAdapter.ProviderAdapterSteerInput,
    { key, message, mcpNotice }: Effect.Success<ReturnType<typeof prepareSteer>>,
  ) {
    yield* showMcpNotice((yield* steered(args)).turn, mcpNotice).pipe(
      context.eventPermit.withPermits(1),
    );
    const { turn, steers } = yield* steered(args);
    const receipt = Deferred.makeUnsafe<LumeReceipt>();
    const steer: LumeSteer = { args, receipt };
    steers.add(steer);
    const submission = yield* lumeCall("session.send", async (signal) => {
      const session = await registration.session();
      signal.throwIfAborted();
      return session.send(message, { key, delivery: "steer" });
    }).pipe(
      Effect.tapError(({ detail }) =>
        Deferred.succeed(receipt, { status: "absent", reason: detail }),
      ),
      Effect.option,
      Effect.raceFirst(Deferred.await(receipt).pipe(Effect.as(Option.none()))),
    );
    return Effect.gen(function* () {
      if (submission._tag === "Some")
        yield* Effect.gen(function* () {
          let answer = yield* Effect.promise(() => receiptOf(submission.value));
          // Sending again could deliver it twice, so an unknown receipt is looked up until the turn ends.
          while (answer.status === "unknown") {
            yield* Effect.sleep(RECHECK);
            answer = yield* Effect.promise(() => lookUpReceipt(key));
          }
          yield* Deferred.succeed(receipt, answer);
        }).pipe(Effect.raceFirst(Deferred.await(receipt)));
      const status = steerStatus(yield* Deferred.await(receipt));
      // The end of the turn told T3 itself.
      yield* Effect.suspend(() =>
        turn.steers?.delete(steer) && status !== undefined
          ? emit(steerUpdate(args, status))
          : Effect.void,
      ).pipe(context.eventPermit.withPermits(1));
      if (status === undefined) return yield* steerDeclined(args);
    });
  });

  /**
   * The receipt of a sent input. Only lume's refusal says at once that nothing was admitted; any
   * other failure, such as a connection that ended before lume answered, may have come after
   * admission, so what lume holds under the key decides. The input is never sent again.
   */
  const receiptOf = async (submission: LumeSubmission): Promise<LumeReceipt> => {
    try {
      await submission.accepted();
      return { status: "admitted" };
    } catch (error) {
      const reason = errorText(error, "no reason given");
      if (error instanceof Error && "code" in error && error.code === "refused")
        return { status: "refused", reason };
      const receipt = await lookUpReceipt(submission.key);
      return receipt.status === "admitted" ? receipt : { ...receipt, reason };
    }
  };

  /** What lume holds under `key`, asked on the link's current Client. */
  const lookUpReceipt = async (key: string): Promise<LumeReceipt> => {
    const inbox = async () => (await registration.session()).inbox();
    try {
      const items = await inbox().catch((error: unknown) => {
        // A Client the link had not yet replaced is gone with the connection; ask the next one.
        if (!(error instanceof ConnectError) || error.reason !== "unreachable") throw error;
        return inbox();
      });
      return items.some((item) => item.key === key)
        ? { status: "admitted" }
        : { status: "absent", reason: "lume has no such message" };
    } catch (error) {
      return { status: "unknown", reason: errorText(error, "no reason given") };
    }
  };

  /** Cancels the run the Session holds; whether it held one. */
  const cancelHeld = async (session: AgentSession) => {
    if ((await session.info()).status !== "held") return false;
    const recovered = await session.recover("cancel");
    if (recovered.status === "re-held")
      throw new Error(`lume still holds the previous run: ${recovered.reason}`);
    return recovered.status === "cancelled";
  };

  const isCompaction = (turn: LumeTurn) =>
    (turn.source.kind === "sent" && turn.source.compact === true) ||
    (turn.view !== undefined && "kind" in turn.view && turn.view.kind === "compact");

  const replyStopRefusal = (id: LumeTurn["providerTurn"]["id"]) =>
    active?.providerTurn.id === id && isCompaction(active)
      ? "Lume cannot stop a compaction separately. Wait for it to finish or stop all work in the Session."
      : undefined;

  /** Stops the run `turn` shows: withdraws its input while lume has not taken it, else ends it. */
  const stopRun = async (turn: LumeTurn, everything: boolean) => {
    const { source } = turn;
    const session = await registration.session();
    const stillWanted = () => {
      if (everything ? latest !== turn : active !== turn) throw new Error("the turn already ended");
    };
    if (isCompaction(turn)) {
      // A compact key isn't an input key. An unscoped abort can hit a later run instead.
      if (!everything) throw new Error("Lume cannot stop a compaction separately");
      if (source.kind === "sent") {
        const inbox = await session.inbox();
        stillWanted();
        const request = inbox.find((entry) => entry.kind === "compact" && entry.key === source.key);
        if (!request) throw new Error("Waiting for the compaction to enter the inbox");
        if (request.status === "pending") {
          // Stop All must also reach the compaction once the run ahead releases the queue.
          if (!(await cancelHeld(session))) await session.abort();
          throw new Error("Waiting for the queued compaction to start");
        }
      }
      stillWanted();
      await session.stop(STOPPED);
      return "ended";
    }
    // A wake has no input of T3's: it stops the run the Session is running.
    const submission = source.kind === "sent" ? session.submission(source.key) : undefined;
    if ((await submission?.withdraw()) === "withdrawn") {
      if (everything) await session.stop(STOPPED);
      return "withdrawn";
    }
    // Each answer takes a while, and what the Session holds or runs then may be a later turn's.
    stillWanted();
    const held = await cancelHeld(session);
    if (held && !everything) return "ended";
    stillWanted();
    if (everything) {
      await session.stop(STOPPED);
      return "ended";
    }
    await (submission ?? session).abort();
    // lume takes an abort of a run it holds and does nothing, so a hold in between asks again.
    if (turn.hold !== undefined) throw new Error("lume held the run before it was aborted");
    return "ended";
  };

  /** Asks lume again until it takes a request, as long as it is `wanted`. */
  const untilTaken = <A, E extends { readonly message: string }>(
    request: Effect.Effect<A, E>,
    wanted: () => boolean,
  ) =>
    request.pipe(
      Effect.tapError((error) => Effect.logDebug("lume has not taken a Stop yet", error)),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- a Stop must not be lost; it ends with the turn it stops, with the next turn's start, or with the session's scope
      Effect.retry({ schedule: Schedule.spaced(RECHECK), while: wanted }),
    );

  /**
   * Stops `turn` in the background. The Stop stays asked for until lume takes it: over a link that
   * is down, a writer that refuses, or a run held meanwhile. The turn ends with its run. With
   * `everything`, the Stop also ends the work beside the reply, and so outlasts the turn.
   */
  const stop = Effect.fnUntraced(function* (turn: LumeTurn, everything = false) {
    if (turn.stop === "asked" && !everything) return;
    turn.stop = "asked";
    yield* untilTaken(
      lumeCall("session.stop", () => stopRun(turn, everything)),
      () => (everything ? latest === turn : active === turn),
    ).pipe(
      Effect.tap(() => Effect.sync(() => (turn.stop = "taken"))),
      Effect.flatMap((result) =>
        result === "withdrawn"
          ? finish(turn, { status: "interrupted", promptDropped: true }).pipe(
              context.eventPermit.withPermits(1),
            )
          : Effect.void,
      ),
      Effect.ignore,
      Effect.forkIn(context.scope),
    );
  });

  /**
   * Stops the turn, or a settled turn's background work: the Calls its runs released and the
   * agents they started. Resolves with the wait for its end, which T3 shows as not answered while
   * lume cannot take the Stop.
   */
  const interrupt = Effect.fn("LumeTurnRunner.interrupt")(function* (
    args: ProviderAdapter.ProviderAdapterInterruptInput,
  ) {
    const turn = active;
    if (args.replyOnly === true && turn?.providerTurn.id !== args.providerTurnId)
      return Effect.void;
    if (!turn && args.requestRuntimeRestart === true) {
      // lume no longer has the Session, and so nothing of it runs.
      if (registration.attachment === undefined) return Effect.void;
      const settled = latest;
      // A later turn is not what this Stop was for, running or ended.
      const wanted = () => active === undefined && latest === settled;
      const stopping = yield* untilTaken(
        lumeCall("session.stop", async () => {
          const session = await registration.session();
          if (!wanted()) throw new Error("a later turn started");
          await session.stop(STOPPED);
        }),
        wanted,
      ).pipe(Effect.forkIn(context.scope));
      return Fiber.join(stopping);
    }
    if (
      !turn ||
      turn.providerTurn.id !== args.providerTurnId ||
      !registration.valid(args.providerThread)
    )
      return yield* lumeProtocolError("This lume turn is no longer active");
    // Without `replyOnly` a runtime restart is a Stop for everything. T3 asks for neither when it
    // starts the turn anew.
    const everything = args.requestRuntimeRestart === true && args.replyOnly !== true;
    const refusal = everything ? undefined : replyStopRefusal(args.providerTurnId);
    if (refusal !== undefined) return yield* lumeProtocolError(refusal);
    yield* stop(turn, everything);
    return Deferred.await(turn.done);
  });

  /** Settles every item T3 can no longer follow, once the Session is gone. */
  const abandon = Effect.fnUntraced(function* () {
    for (const ended of lingering.values())
      for (const turn of ended) yield* items.abandon(turn, "interrupted");
    lingering.clear();
    background.clear();
  });

  return {
    get active() {
      return active;
    },
    get hasConsumer() {
      return latest !== undefined && !context.cutRuns.has(latest.input.runId);
    },
    /** Whether released Calls of ended turns still run. */
    get pendingBackgroundWork() {
      return lingering.size > 0;
    },
    abandon,
    /** Forgets the Session it followed, before the thread takes another one. */
    reset: Effect.fnUntraced(function* () {
      yield* abandon();
      turns = undefined;
      cutTurns = [];
      storedThrough = undefined;
      restartRunId = undefined;
      caughtUp = Deferred.makeUnsafe<void>();
      for (const seen of [sent, unconfirmedBeforeCatchUp, offered, wakes, failedWakes, shownBefore])
        seen.clear();
    }),
    /**
     * Takes what T3 stored of the thread's turns, before the thread takes its Session. `restarts`
     * names the run T3 loads it for, when that one goes on with the last cut turn.
     */
    restore: (stored: ProviderAdapter.ProviderAdapterStoredTurns, restarts: RunId | undefined) => {
      for (const { nativeTurnRef, runAttemptId } of stored.providerTurns)
        if (nativeTurnRef?.nativeId != null)
          shownBefore.set(nativeTurnRef.nativeId, { attemptId: runAttemptId });
      cutTurns = stored.cut;
      restartRunId = restarts;
    },
    /** Hands the wait for a restart continuation to the run that retries it. */
    retryRestart: (runId: RunId, retryRunId: RunId) => {
      if (restartRunId === runId) restartRunId = retryRunId;
    },
    /** T3 will not start restart continuation `runId`, so the run it was to adopt is a wake. */
    endRestart: Effect.fnUntraced(function* (runId: RunId) {
      if (restartRunId !== runId) return;
      restartRunId = undefined;
      for (const view of turns ?? []) yield* offerWakes(view, false);
    }, context.eventPermit.withPermits(1)),
    start,
    prepareSteer,
    steer,
    replyStopRefusal,
    interrupt,
    finish,
    project,
    retryFailedWakes: Effect.gen(function* () {
      // A wake that fails again belongs to the next catch-up, not this one.
      for (const [id, source] of new Map(failedWakes)) {
        failedWakes.delete(id);
        offered.delete(id);
        yield* offer(id, source);
      }
    }),
  };
}

export type LumeTurnRunner = ReturnType<typeof makeLumeTurnRunner>;
