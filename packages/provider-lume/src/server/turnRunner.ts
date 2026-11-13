import type { ObservedSessionEvent, SessionModelsResult } from "@repo/protocol";
import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as SubscriptionRef from "effect/SubscriptionRef";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { applyLumeSelection } from "./applySelection.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import type { LumeForms } from "./forms.ts";
import { lumeTurnOutcome, lumeTurnTokenUsage, type LumeTurnOutcome } from "./projection.ts";
import type { LumeRecords } from "./records.ts";
import type { LumeRegistration } from "./registration.ts";
import { lumeContextWindow } from "./selection.ts";
import type { LumeTools } from "./tools.ts";
import { terminalStatus, type LumeItemContext, type LumeTurn, type LumeTurnItems } from "./turn.ts";
import type { LumeTurns } from "./turns.ts";

interface PendingSteer {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
}

export interface LumeTurnRunnerContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly scope: Scope.Scope;
  readonly eventPermit: Semaphore.Semaphore;
  readonly catalog: SubscriptionRef.SubscriptionRef<SessionModelsResult | undefined> | undefined;
  readonly items: LumeTurnItems;
  readonly tools: Pick<LumeTools, "apply" | "settleTurn">;
  readonly turns: LumeTurns;
  readonly forms: Pick<LumeForms, "size">;
  readonly records: LumeRecords;
  readonly registration: Pick<LumeRegistration, "connection" | "valid">;
  readonly messageText: (
    message: ProviderAdapter.ProviderAdapterV2TurnMessage,
  ) => Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError>;
}

const userMessage = (text: string, instructions: string | undefined) => ({
  role: "user" as const,
  content: [
    { type: "text" as const, text },
    ...(instructions === undefined ? [] : [{ type: "text" as const, text: instructions }]),
  ],
});

/**
 * Runs T3's turns on lume: sends, steers and stops them, projects the events of the lume turns
 * each shows, and publishes its terminal. A continuation run adopts a held wake instead of sending.
 */
export function makeLumeTurnRunner(context: LumeTurnRunnerContext) {
  const { driver, idAllocator, emit, items, tools, turns, records, registration } = context;
  const steers = new Map<string, PendingSteer>();
  const failureDetails = new Map<string, string>();

  // Projection helpers run for every streamed frame, so they stay untraced.
  const completeSteer = Effect.fnUntraced(function* (
    inputId: string,
    status: "completed" | "cancelled",
  ) {
    const steer = steers.get(inputId);
    if (!steer) return;
    steers.delete(inputId);
    yield* emit({ type: "steer.updated", driver, ...steer, status });
  });

  const finish = Effect.fnUntraced(function* (
    turn: LumeTurn,
    outcome: LumeTurnOutcome,
    disposition: "reusable" | "broken" = "reusable",
    usage?: Extract<ObservedSessionEvent, { readonly type: "turn_end" }>["usage"],
  ) {
    if (turns.active !== turn) return;
    const completedAt = yield* DateTime.now;
    const itemStatus = terminalStatus(outcome.status);
    yield* items.settle(turn, itemStatus);
    yield* tools.settleTurn(turn, itemStatus);
    const failureItemOrdinal = turn.nextOrdinal++;
    const contextWindow = lumeContextWindow(
      registration.connection?.catalog,
      turn.providerTurn.model,
    );
    const tokens = turn.contextTokens;
    turn.providerTurn = {
      ...turn.providerTurn,
      status: outcome.status,
      completedAt,
      ...(usage === undefined
        ? {}
        : {
            turnTokenUsage: lumeTurnTokenUsage({
              usage,
              hasSubagents: turn.hasSubagents,
              model: turn.providerTurn.model,
            }),
          }),
      ...(tokens === undefined
        ? {}
        : {
            tokenUsage: {
              usedTokens: tokens,
              ...(contextWindow === undefined ? {} : { maxTokens: contextWindow }),
              updatedAt: DateTime.formatIso(completedAt),
            },
          }),
    };
    turns.end(turn);
    yield* emit({
      type: "provider_turn.updated",
      driver,
      threadId: turn.input.threadId,
      providerTurn: turn.providerTurn,
    });
    // Background calls and executor children outlive the turn; lume reports their end later.
    yield* records.holdTurn(turn.providerTurn.id);
    yield* records.updateThread({
      status: disposition === "broken" ? "error" : "idle",
      ...(tokens === undefined
        ? {}
        : {
            contextUsage: {
              usedTokens: tokens,
              ...(contextWindow === undefined ? {} : { maxTokens: contextWindow }),
            },
          }),
    });
    yield* records.updateSession(
      disposition === "broken" ? "error" : context.forms.size > 0 ? "waiting" : "ready",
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

  // `turnId` is the lume turn the event belongs to: the running one, or a held wake's.
  const handleTurnEvent = Effect.fnUntraced(function* (
    turn: LumeTurn,
    turnId: string,
    event: ObservedSessionEvent,
  ) {
    if (event.type === "turn_start") {
      if (turnId !== turn.nativeId) return;
      turn.providerTurn = { ...turn.providerTurn, model: event.model };
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId: turn.input.threadId,
        providerTurn: turn.providerTurn,
      });
      return;
    }
    if (event.type === "turn_end") {
      if (turnId !== turn.nativeId) return;
      const outcome = lumeTurnOutcome({ ...event, failureDetail: failureDetails.get(turnId) });
      failureDetails.delete(turnId);
      yield* finish(
        turn,
        outcome.status === "interrupted" || !turn.interruptRequested
          ? outcome
          : { status: "interrupted" },
        "reusable",
        event.usage,
      );
      return;
    }
    if (yield* items.apply(turn, event)) return;
    yield* tools.apply(turn, event);
  });

  const start = Effect.fn("LumeTurnRunner.start")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    const conn = registration.connection;
    if (!conn || !registration.valid(turnInput.providerThread))
      return yield* lumeProtocolError("This lume thread is not attached to this session");
    if (turns.active)
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: "lume already has an active turn; queue through the orchestrator",
        reason: "previous_turn_active",
      });
    if (turnInput.runtimePolicy.interactionMode === "plan")
      return yield* lumeProtocolError("lume does not support dedicated Plan mode");
    const continuation =
      turnInput.message.createdBy === "agent" && turnInput.message.creationSource === "provider";
    if (!continuation) {
      const model = yield* applyLumeSelection(
        conn,
        turnInput.modelSelection,
        context.instanceId,
        context.catalog,
      );
      if (model !== undefined) records.setModel(model);
    }
    const text = continuation ? "" : yield* context.messageText(turnInput.message);
    // lume caps input ids at 128 characters; they only correlate within this session.
    const inputId = continuation ? undefined : yield* randomUuidV4;
    const bound = yield* Deferred.make<string>();
    const done = yield* Deferred.make<void>();
    // Taking the wake and making the turn active is one step, so no event falls between them.
    const turn = yield* Effect.gen(function* () {
      const held = continuation ? turns.adopt(turnInput.message.messageId) : turns.takeRunning();
      const key = continuation && held ? held.nativeId : turnInput.message.messageId;
      const startedAt = yield* DateTime.now;
      const created: LumeTurn = {
        input: turnInput,
        key,
        inputId,
        bound,
        done,
        joined: new Set(),
        ordinals: new Map(),
        started: new Map(),
        parts: new Map(),
        dirty: new Set(),
        tools: new Map(),
        providerTurn: {
          id: idAllocator.derive.providerTurn({
            driver,
            nativeTurnId: `${context.instanceId}:${conn.session.sessionId}:${key}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: null,
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        },
        nativeId: undefined,
        nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
        flushScheduled: false,
        interruptRequested: false,
        compaction: undefined,
        contextTokens: undefined,
        hasSubagents: false,
      };
      records.setThread(turnInput.providerThread);
      turns.begin(created);
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId: turnInput.threadId,
        providerTurn: created.providerTurn,
      });
      yield* records.updateThread({
        status: "active",
        firstRunOrdinal: turnInput.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
        lastRunOrdinal: turnInput.runOrdinal,
      });
      yield* records.updateSession("running");
      // A continuation whose wake is gone has nothing left to show.
      if (continuation && !held) yield* finish(created, { status: "completed" });
      if (held) {
        if (continuation) yield* turns.bind(created, held.nativeId);
        else created.joined.add(held.nativeId);
        for (const event of held.events) yield* handleTurnEvent(created, held.nativeId, event);
      }
      return created;
    }).pipe(context.eventPermit.withPermits(1));
    if (continuation) return;
    const instructions = buildRuntimeInstructions({
      harness: "lume",
      model: records.session.model ?? undefined,
    });
    // send resolves once lume delivered the input; the turn's events arrive meanwhile.
    yield* lumeCall("session.send", () =>
      conn.attachment.send({
        message: userMessage(text, instructions),
        delivery: "queue",
        ...(inputId === undefined ? {} : { inputId }),
      }),
    ).pipe(
      Effect.flatMap((result) =>
        result.accepted
          ? Effect.void
          : Effect.fail(lumeProtocolError("lume could not take the message's attachments")),
      ),
      Effect.catch((error) =>
        finish(
          turn,
          turn.interruptRequested
            ? { status: "interrupted" }
            : { status: "failed", message: error.detail, failureClass: "provider_error" },
        ).pipe(context.eventPermit.withPermits(1)),
      ),
      Effect.forkIn(context.scope),
    );
  });

  const steer = Effect.fn("LumeTurnRunner.steer")(function* (
    args: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) {
    const conn = registration.connection;
    const turn = turns.active;
    if (
      !conn ||
      !turn ||
      turn.providerTurn.id !== args.providerTurnId ||
      !registration.valid(args.providerThread)
    )
      return yield* lumeProtocolError("This lume turn cannot be steered");
    const text = yield* context.messageText(args.message);
    const inputId = yield* randomUuidV4;
    yield* Effect.gen(function* () {
      steers.set(inputId, {
        threadId: args.threadId,
        runId: args.runId,
        messageId: args.message.messageId,
      });
      yield* emit({
        type: "steer.updated",
        driver,
        threadId: args.threadId,
        runId: args.runId,
        messageId: args.message.messageId,
        status: "pending",
      });
    }).pipe(context.eventPermit.withPermits(1));
    // A steer that misses its turn stays queued in lume and opens the next turn, so it stays
    // pending until lume delivers it, and is cancelled only if lume drops it.
    yield* lumeCall("session.send", () =>
      conn.attachment.send({ message: userMessage(text, undefined), delivery: "steer", inputId }),
    ).pipe(
      // A missed steer resolves only with the next turn; events keep flowing meanwhile.
      Effect.matchEffect({
        onFailure: () =>
          completeSteer(inputId, "cancelled").pipe(context.eventPermit.withPermits(1)),
        onSuccess: () =>
          completeSteer(inputId, "completed").pipe(context.eventPermit.withPermits(1)),
      }),
      Effect.forkIn(context.scope),
    );
  });

  /** Stops the turn; resolves with the turn whose end the caller awaits, if any. */
  const interrupt = Effect.fn("LumeTurnRunner.interrupt")(function* (
    args: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) {
    const conn = registration.connection;
    const turn = turns.active;
    if (!turn && args.requestRuntimeRestart === true && !records.hasPendingWork()) return undefined;
    if (
      !conn ||
      !turn ||
      turn.providerTurn.id !== args.providerTurnId ||
      !registration.valid(args.providerThread)
    )
      return yield* lumeProtocolError("This lume turn is no longer active");
    turn.interruptRequested = true;
    // Stop can arrive before lume admitted the turn; its queued lifecycle names it.
    const turnId = yield* Effect.raceFirst(
      Deferred.await(turn.bound).pipe(Effect.asSome),
      Deferred.await(turn.done).pipe(Effect.as(Option.none<string>())),
    );
    if (Option.isNone(turnId)) return turn;
    const aborted = yield* lumeCall("session.abort", () =>
      conn.attachment.abort({ turnId: turnId.value }),
    );
    if (!aborted.aborted && turn.inputId !== undefined) {
      const inputId = turn.inputId;
      const withdrawn = yield* lumeCall("session.withdrawQueued", () =>
        conn.attachment.withdrawQueued({ inputIds: [inputId] }),
      );
      // The turn started between the two requests.
      if (withdrawn.withdrawn === 0)
        yield* lumeCall("session.abort", () => conn.attachment.abort({ turnId: turnId.value }));
    }
    return turn;
  });

  return {
    start,
    steer,
    interrupt,
    finish,
    handleTurnEvent,
    completeSteer,
    noteFailureDetail: (turnId: string, detail: string) => {
      failureDetails.set(turnId, detail);
    },
  };
}
