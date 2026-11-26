import type { Message } from "@repo/data";
import type { AgentInput } from "@repo/session-model";
import type { PersistentList, TranscriptView, TurnView } from "@repo/transcript";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import { lumeTurnOutcome, lumeTurnTokenUsage, type LumeTurnOutcome } from "./projection.ts";
import type { LumeRecords } from "./records.ts";
import type { LumeRegistration } from "./registration.ts";
import type { LumeItemContext, LumeTurn, LumeTurnItems } from "./turn.ts";

/** T3's label for the model the Session runs when T3 asks for none. */
export const LUME_DEFAULT_MODEL = "default";

export interface LumeTurnRunnerContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly scope: Scope.Scope;
  readonly eventPermit: Semaphore.Semaphore;
  readonly items: LumeTurnItems;
  readonly records: LumeRecords;
  readonly registration: Pick<LumeRegistration, "attachment" | "session" | "valid">;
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

const terminalItemStatus = (status: LumeTurnOutcome["status"]) =>
  status === "completed" ? "completed" : status === "failed" ? "failed" : "interrupted";

/**
 * Runs T3's turns on lume: sends, steers and stops them, and projects the transcript turn each
 * one sent onto T3's items until it ends.
 *
 * A lume turn T3 did not send (another client's prompt, a late result's run) is not
 * shown; continuations, queued inputs and recovery of held runs are not ported.
 */
export function makeLumeTurnRunner(context: LumeTurnRunnerContext) {
  const { driver, idAllocator, emit, items, records, registration } = context;
  let active: LumeTurn | undefined;
  let turns: PersistentList<TurnView> | undefined;

  const finish = Effect.fnUntraced(function* (
    turn: LumeTurn,
    outcome: LumeTurnOutcome,
    disposition: "reusable" | "broken" = "reusable",
    view?: TranscriptView,
  ) {
    if (active !== turn) return;
    active = undefined;
    const completedAt = yield* DateTime.now;
    yield* items.settle(turn, terminalItemStatus(outcome.status));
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

  /** The active turn's transcript turn, among those `view` changed since the last projection. */
  const activeTurnView = (turn: LumeTurn, view: TranscriptView) => {
    const previous = turns;
    turns = view.turns;
    const changed =
      previous === undefined
        ? Array.from({ length: view.turns.length }, (_, index) => index)
        : [...view.turns.changes(previous)];
    for (const index of changed) {
      const candidate = view.turns.at(index);
      if (candidate?.key === turn.sendKey) return candidate;
    }
    return undefined;
  };

  /** Projects a changed transcript onto the active turn, and ends it once its run ended. */
  const project = Effect.fnUntraced(function* (view: TranscriptView) {
    const turn = active;
    if (!turn) {
      turns = view.turns;
      return;
    }
    const found = activeTurnView(turn, view);
    if (found === undefined) return;
    if (
      turn.view === undefined ||
      (view.model !== undefined && view.model.model !== turn.providerTurn.model)
    ) {
      turn.providerTurn = {
        ...turn.providerTurn,
        nativeTurnRef: items.nativeRef(found.item),
        ...(view.model === undefined ? {} : { model: view.model.model }),
      };
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId: turn.input.threadId,
        providerTurn: turn.providerTurn,
      });
    }
    yield* items.project(turn, found);
    const outcome = lumeTurnOutcome(found, turn.interruptRequested);
    if (outcome) yield* finish(turn, outcome, "reusable", view);
  });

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
    const text = yield* context.messageText(turnInput.message);
    // Presets, roles and thinking levels are not ported; a model T3 names is
    // sent with the prompt, which lume records as a switch, and Default keeps the Session's.
    const model =
      turnInput.modelSelection.model === LUME_DEFAULT_MODEL
        ? undefined
        : turnInput.modelSelection.model;
    if (model !== undefined) records.setModel(model);
    const instructions = buildRuntimeInstructions({
      harness: "lume",
      model: records.session.model ?? undefined,
    });
    const message = yield* userMessage(text, instructions);
    const input: AgentInput = model === undefined ? message : { prompt: message, model };
    // lume caps keys at 128 characters; the key only correlates within this Session.
    const sendKey = yield* randomUuidV4;
    const done = yield* Deferred.make<void>();
    const startedAt = yield* DateTime.now;
    const sessionId = registration.attachment?.sessionId ?? "none";
    const key = turnInput.message.messageId;
    const turn: LumeTurn = {
      input: turnInput,
      key,
      sendKey,
      done,
      ordinals: new Map(),
      started: new Map(),
      shown: new Map(),
      open: new Map(),
      submission: undefined,
      view: undefined,
      providerTurn: {
        id: idAllocator.derive.providerTurn({
          driver,
          nativeTurnId: `${context.instanceId}:${sessionId}:${key}`,
        }),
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
      yield* records.updateSession("running");
    }).pipe(context.eventPermit.withPermits(1));

    const failSend = (error: ProviderAdapter.ProviderAdapterProtocolError) =>
      finish(
        turn,
        turn.interruptRequested
          ? { status: "interrupted" }
          : { status: "failed", message: error.detail, failureClass: "provider_error" },
      ).pipe(context.eventPermit.withPermits(1));
    const sent = yield* lumeCall("session.send", async () => {
      const session = await registration.session();
      return session.send(input, { key: sendKey });
    }).pipe(Effect.tapError(failSend), Effect.option);
    if (sent._tag === "None") return;
    turn.submission = sent.value;
    // Admission resolves once lume took the input; the turn's transcript changes arrive meanwhile.
    yield* lumeCall("session.send", () => sent.value.accepted()).pipe(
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

  /**
   * Stops the turn: withdraws its input while lume has not taken it, else aborts its run. Resolves
   * with the turn whose end the caller awaits, if any.
   */
  const interrupt = Effect.fn("LumeTurnRunner.interrupt")(function* (
    args: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) {
    const turn = active;
    if (!turn && args.requestRuntimeRestart === true) return undefined;
    if (
      !turn ||
      turn.providerTurn.id !== args.providerTurnId ||
      !registration.valid(args.providerThread)
    )
      return yield* lumeProtocolError("This lume turn is no longer active");
    turn.interruptRequested = true;
    const submission = turn.submission;
    if (!submission) return turn;
    const withdrawn = yield* lumeCall("session.withdraw", () => submission.withdraw());
    if (withdrawn === "withdrawn")
      yield* finish(turn, { status: "interrupted" }).pipe(context.eventPermit.withPermits(1));
    else yield* lumeCall("session.abort", () => submission.abort());
    return turn;
  });

  return {
    get active() {
      return active;
    },
    start,
    steer,
    interrupt,
    finish,
    project,
  };
}

export type LumeTurnRunner = ReturnType<typeof makeLumeTurnRunner>;
