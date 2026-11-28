import type { Message } from "@repo/data";
import { ConnectError } from "@repo/session-client";
import type { PersistentList, TranscriptView, TurnPart, TurnView } from "@repo/transcript";
import type { MessageId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import type { LumeBackground } from "./background.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import { lumeTurnOutcome, lumeTurnTokenUsage, type LumeTurnOutcome } from "./projection.ts";
import type { LumeRecords } from "./records.ts";
import type { LumeRegistration } from "./registration.ts";
import {
  type LumeItemContext,
  type LumeRun,
  type LumeSource,
  type LumeTurn,
  type LumeTurnItems,
  lumeRunOf,
} from "./turn.ts";
import type { LumeWaits } from "./waits.ts";

export interface LumeTurnRunnerContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly scope: Scope.Scope;
  /** The app thread the Session was opened for. */
  readonly threadId: ProviderAdapter.ProviderAdapterV2TurnInput["threadId"];
  readonly eventPermit: Semaphore.Semaphore;
  readonly items: LumeTurnItems;
  readonly records: LumeRecords;
  /** The Session's roster of background Calls, which the thread lists. */
  readonly background: LumeBackground;
  readonly registration: Pick<LumeRegistration, "attachment" | "session" | "valid">;
  readonly waits: Pick<LumeWaits, "apply">;
  /** The message a wake's continuation run carries, stable for the run it adopts. */
  readonly wakeMessageId: (wake: string) => MessageId;
  readonly continuations: LumeContinuations | undefined;
  /**
   * Applies T3's model selection to the Session before its input is sent; resolves with the model
   * it runs, when known.
   */
  readonly select: (
    selection: ProviderAdapter.ProviderAdapterV2TurnInput["modelSelection"],
  ) => Effect.Effect<string | undefined, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly messageText: (
    message: ProviderAdapter.ProviderAdapterV2TurnMessage,
  ) => Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError>;
}

const userMessage = Effect.fnUntraced(function* (text: string, instructions?: string) {
  const message: Message = {
    id: yield* randomUuidV4,
    role: "user",
    content: [
      { type: "text", text },
      ...(instructions === undefined ? [] : [{ type: "text" as const, text: instructions }]),
    ],
  };
  return message;
});

/** Run states whose run started: a wake shows them. */
const STARTED: ReadonlySet<LumeRun["state"]> = new Set(["running", "done", "failed"]);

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
  let turns: PersistentList<TurnView> | undefined;
  /** The keys T3 sent its inputs under: their turns are T3's own, never wakes. */
  const sent = new Set<string>();
  /** Every run offered as a wake, by its wake id, so none is offered twice. */
  const offered = new Set<string>();
  /** The wakes offered and not yet adopted, by the continuation message that adopts them. */
  const wakes = new Map<MessageId, { readonly id: string; readonly source: LumeSource }>();
  /** Ended T3 turns whose released Calls still run, by the transcript turn they show. */
  const lingering = new Map<string, Set<LumeTurn>>();

  const finish = Effect.fnUntraced(function* (
    turn: LumeTurn,
    outcome: LumeTurnOutcome,
    disposition: "reusable" | "broken" = "reusable",
    view?: TranscriptView,
  ) {
    if (active !== turn) return;
    active = undefined;
    const completedAt = yield* DateTime.now;
    if (disposition === "broken") yield* items.abandon(turn, terminalItemStatus(outcome.status));
    else yield* items.settle(turn, terminalItemStatus(outcome.status));
    if (turn.background.size > 0) {
      const item = turnItemOf(turn);
      if (item !== undefined) lingering.set(item, (lingering.get(item) ?? new Set()).add(turn));
    }
    const failureItemOrdinal = turn.nextOrdinal++;
    const usage = turn.view?.usage;
    const tokens = view?.context?.inputTokens;
    turn.providerTurn = {
      ...turn.providerTurn,
      status: outcome.status,
      completedAt,
      ...(usage === undefined
        ? {}
        : { turnTokenUsage: lumeTurnTokenUsage({ usage, model: turn.providerTurn.model }) }),
      ...(tokens === undefined
        ? {}
        : { tokenUsage: { usedTokens: tokens, updatedAt: DateTime.formatIso(completedAt) } }),
    };
    yield* emit({
      type: "provider_turn.updated",
      driver,
      threadId: turn.input.threadId,
      providerTurn: turn.providerTurn,
    });
    yield* records.updateThread({
      status: disposition === "broken" ? "error" : "idle",
      ...(tokens === undefined ? {} : { contextUsage: { usedTokens: tokens } }),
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
      dispatchIfCurrent: (dispatch) =>
        wakes.get(messageId) === wake ? Effect.asSome(dispatch) : Effect.succeedNone,
      clearIfCurrent: () =>
        Effect.sync(() => {
          if (wakes.get(messageId) === wake) wakes.delete(messageId);
        }),
    });
  });

  /** Brings `turn` up to `run`, and ends it once the run ended or is held. */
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
    yield* items.project(turn, run);
    if (run.state === "held")
      return yield* finish(turn, {
        status: "failed",
        message:
          "lume holds this run for recovery. Your next message cancels it; another lume client can resume it.",
        failureClass: "provider_error",
      });
    const outcome = lumeTurnOutcome(run, turn.interruptRequested);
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

  /**
   * Offers the runs of `view` no T3 turn shows that started, as wakes: running ones, and ones
   * that started and ended while the link was down. Runs that had ended before the first
   * projection are history, which `history` marks offered instead.
   */
  const offerWakes = Effect.fnUntraced(function* (view: TurnView, history: boolean) {
    const shown = (run: LumeRun) => active !== undefined && lumeRunOf(active.source, view) === run;
    const wake = (id: string, run: LumeRun) => {
      if (history && run.state !== "running") offered.add(id);
      return STARTED.has(run.state) && !shown(run);
    };
    if (wake(`turn:${view.item}`, view) && !sent.has(view.key))
      yield* offer(`turn:${view.item}`, { kind: "turn", item: view.item });
    for (const linked of view.linked) {
      const id = `linked:${view.item}:${linked.item}`;
      if (wake(id, linked))
        yield* offer(id, { kind: "linked", turn: view.item, item: linked.item });
    }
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
      yield* offerWakes(turnView, previous === undefined);
    }
    // The Session's own status while a turn runs: `waiting` while its run awaits a wait.
    if (active !== undefined && (view.status === "running" || view.status === "waiting"))
      yield* records.updateSession(view.status);
    // An idle Session waits on nothing, so no awaited Call it lists still runs.
    if (view.status === "idle") roster = background.idle() || roster;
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

  /**
   * Starts a T3 turn. A continuation turn adopts the wake its message names and shows that run;
   * any other sends its message, first cancelling a run the Session holds, which would otherwise
   * keep the input from running.
   */
  const start = Effect.fn("LumeTurnRunner.start")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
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
    const wake = continuation ? wakes.get(turnInput.message.messageId) : undefined;
    if (wake) wakes.delete(turnInput.message.messageId);
    let input: Message | undefined;
    let model: string | undefined;
    if (!continuation) {
      const text = yield* context.messageText(turnInput.message);
      model = yield* context.select(turnInput.modelSelection);
      if (model !== undefined) records.setModel(model);
      const instructions = buildRuntimeInstructions({
        harness: "lume",
        model: records.session.model ?? undefined,
      });
      input = yield* userMessage(text, instructions);
    }
    // lume caps keys at 128 characters; the key only correlates within this Session.
    const sendKey = yield* randomUuidV4;
    const done = yield* Deferred.make<void>();
    const startedAt = yield* DateTime.now;
    const sessionId = registration.attachment?.sessionId ?? "none";
    const key = wake?.id ?? turnInput.message.messageId;
    const providerTurnId = idAllocator.derive.providerTurn({
      driver,
      nativeTurnId: `${context.instanceId}:${sessionId}:${key}`,
    });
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
      source: wake?.source ?? { kind: "sent", key: sendKey },
      done,
      ordinals: new Map(),
      started: new Map(),
      shown: new Map(),
      open: new Map(),
      background: new Map(),
      view: undefined,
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
      interruptRequested: false,
    };
    if (input !== undefined) sent.add(sendKey);
    yield* Effect.gen(function* () {
      records.setThread(turnInput.providerThread);
      active = turn;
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
      // A continuation shows its run as it stands; one whose wake is gone has nothing to show.
      const found = wake === undefined ? undefined : currentRun(wake.source);
      yield* records.updateSession(found?.view.status === "waiting" ? "waiting" : "running");
      if (input !== undefined) return;
      if (found === undefined) return yield* finish(turn, { status: "completed" });
      yield* follow(turn, found.run, found.view);
    }).pipe(context.eventPermit.withPermits(1));
    if (input === undefined) return;
    const message = input;

    const failSend = (error: ProviderAdapter.ProviderAdapterProtocolError) =>
      finish(
        turn,
        turn.interruptRequested
          ? { status: "interrupted" }
          : { status: "failed", message: error.detail, failureClass: "provider_error" },
      ).pipe(context.eventPermit.withPermits(1));
    const submitted = yield* lumeCall("session.send", async () => {
      const session = await registration.session();
      // ACP does the same: an input sent behind a held run never runs, and T3 offers no choice.
      if ((await session.info()).status === "held") {
        const recovered = await session.recover("cancel");
        if (recovered.status === "re-held")
          throw new Error(`lume still holds the previous run: ${recovered.reason}`);
      }
      return session.send(message, { key: sendKey });
    }).pipe(Effect.tapError(failSend), Effect.option);
    if (submitted._tag === "None") return;
    // Admission resolves once lume took the input; the turn's transcript changes arrive meanwhile.
    yield* lumeCall("session.send", () => submitted.value.accepted()).pipe(
      Effect.catch(failSend),
      Effect.forkIn(context.scope),
    );
  });

  const steer = Effect.fn("LumeTurnRunner.steer")(function* (
    args: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) {
    const turn = active;
    if (
      !turn ||
      turn.providerTurn.id !== args.providerTurnId ||
      !registration.valid(args.providerThread)
    )
      return yield* lumeProtocolError("This lume turn cannot be steered");
    const text = yield* context.messageText(args.message);
    const steerKey = yield* randomUuidV4;
    const steerMessage = yield* userMessage(text);
    const steer = { threadId: args.threadId, runId: args.runId, messageId: args.message.messageId };
    yield* emit({ type: "steer.updated", driver, ...steer, status: "pending" }).pipe(
      context.eventPermit.withPermits(1),
    );
    // A steer lume admitted joins the running turn at its next boundary, or opens the next turn.
    yield* lumeCall("session.send", async () => {
      const session = await registration.session();
      return session.send(steerMessage, { key: steerKey, delivery: "steer" }).accepted();
    }).pipe(
      Effect.matchEffect({
        onFailure: () => emit({ type: "steer.updated", driver, ...steer, status: "cancelled" }),
        onSuccess: () => emit({ type: "steer.updated", driver, ...steer, status: "completed" }),
      }),
      context.eventPermit.withPermits(1),
      Effect.forkIn(context.scope),
    );
  });

  /** Cancels in lume every Call the roster lists running; lume settles them, which clears it. */
  const cancelReleased = Effect.fnUntraced(function* () {
    const calls = background.calls;
    if (calls.length === 0) return;
    const session = yield* lumeCall("session", () => registration.session());
    for (const call of calls)
      yield* lumeCall("session.cancelCall", () =>
        session.cancelCall(call, "Stopped from T3 Code."),
      );
  });

  /**
   * Aborts the run of the input sent under `key`, observed again by its key on the link's current
   * Client: a Submission from before a reconnect is gone with its connection. A connection that
   * ends under the abort is retried once on the Client the link moves to.
   */
  const abortSent = async (key: string) => {
    const abort = async () => (await registration.session()).submission(key).abort();
    try {
      await abort();
    } catch (error) {
      if (!(error instanceof ConnectError) || error.reason !== "unreachable") throw error;
      await abort();
    }
  };

  /**
   * Stops the turn: withdraws its input while lume has not taken it, else aborts its run; a wake
   * aborts the Session's running run. Resolves
   * with the turn whose end the caller awaits, if any.
   */
  const interrupt = Effect.fn("LumeTurnRunner.interrupt")(function* (
    args: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) {
    const turn = active;
    // A settled turn's Stop stops the thread's background work: the Calls its runs released.
    if (!turn && args.requestRuntimeRestart === true) {
      yield* cancelReleased();
      return undefined;
    }
    if (
      !turn ||
      turn.providerTurn.id !== args.providerTurnId ||
      !registration.valid(args.providerThread)
    )
      return yield* lumeProtocolError("This lume turn is no longer active");
    turn.interruptRequested = true;
    const source = turn.source;
    // A wake has no input of T3's: it stops the run the Session is running.
    if (source.kind !== "sent") {
      yield* lumeCall("session.abort", async () => (await registration.session()).abort());
      return turn;
    }
    const withdrawn = yield* lumeCall("session.withdraw", async () =>
      (await registration.session()).submission(source.key).withdraw(),
    );
    if (withdrawn === "withdrawn")
      yield* finish(turn, { status: "interrupted" }).pipe(context.eventPermit.withPermits(1));
    else yield* lumeCall("session.abort", () => abortSent(source.key));
    return turn;
  });

  return {
    get active() {
      return active;
    },
    /** Whether released Calls of ended turns still run. */
    get pendingBackgroundWork() {
      return lingering.size > 0;
    },
    /** Settles every item T3 can no longer follow, once the Session is gone. */
    abandon: Effect.fnUntraced(function* () {
      for (const ended of lingering.values())
        for (const turn of ended) yield* items.abandon(turn, "interrupted");
      lingering.clear();
      background.clear();
    }),
    start,
    steer,
    interrupt,
    finish,
    project,
  };
}

export type LumeTurnRunner = ReturnType<typeof makeLumeTurnRunner>;
