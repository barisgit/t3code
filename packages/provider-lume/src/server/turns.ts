import {
  acceptsTurnLifecycle,
  type LiveStateSnapshot,
  type ObservedSessionEvent,
  type PendingInputSnapshot,
  type TurnLifecycle,
} from "@repo/protocol";
import type { MessageId, OrchestrationV2ProviderThread } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { owns, type LumeItemContext, type LumeTurn, type LumeTurnItems } from "./turn.ts";

/** A lume turn no T3 turn asked for, held with its events until a continuation run adopts it. */
export interface LumeWake {
  readonly nativeId: string;
  readonly messageId: MessageId;
  readonly events: Array<ObservedSessionEvent>;
}

export interface LumeTurnsContext extends Pick<LumeItemContext, "driver" | "emit"> {
  readonly items: Pick<LumeTurnItems, "nativeRef">;
  readonly thread: () => OrchestrationV2ProviderThread | undefined;
  /** The message a wake's continuation run carries, stable for the lume turn it adopts. */
  readonly wakeMessageId: (turnId: string) => MessageId;
  readonly continuations:
    | {
        readonly offer: (
          request: ProviderContinuationRequests.ProviderContinuationRequest,
        ) => Effect.Effect<void>;
      }
    | undefined;
}

/** The events that rebuild what the running turn had streamed when lume took `live`. */
const liveStateEvents = (live: LiveStateSnapshot) => {
  const events: Array<ObservedSessionEvent> = [];
  const compaction = live.compaction;
  if (compaction) {
    const entryId = compaction.entryId;
    events.push({
      type: "compaction_start",
      reason: compaction.reason,
      ...(entryId === undefined ? {} : { entryId }),
    });
    if (entryId !== undefined && compaction.summary !== undefined)
      events.push({ type: "compaction_summary_update", entryId, summary: compaction.summary });
  }
  for (const reasoning of live.assistantReasoning ?? [])
    events.push({ type: "assistant_reasoning_update", ...reasoning });
  for (const text of live.assistantText) events.push({ type: "assistant_text_update", ...text });
  for (const tool of live.toolActivity) {
    // A call still streaming its input has no row yet, as when T3 watches it live.
    if (tool.input === undefined) continue;
    const call = {
      stepIndex: tool.stepIndex,
      toolCallId: tool.toolCallId,
      toolId: tool.toolId,
      toolName: tool.toolName,
      revision: tool.revision,
      input: tool.input,
      ...(tool.responseId === undefined ? {} : { responseId: tool.responseId }),
    };
    events.push({
      type: "tool_start",
      ...call,
      ...(tool.callId === undefined ? {} : { callId: tool.callId }),
    });
    if (tool.partial !== undefined)
      events.push({
        type: "tool_update",
        ...call,
        partial: tool.partial,
        bounds: tool.bounds ?? {},
      });
    if (tool.childSessionIds !== undefined && tool.childSessionIds.length > 0)
      events.push({ type: "tool_link", ...call, childSessionIds: tool.childSessionIds });
  }
  return events;
};

/**
 * Which lume turn T3's runs show. The Session's public lifecycle follows lume's own acceptance
 * rule, so a parent waiting on its children or a private turn never takes it over. A turn lume
 * runs with no T3 turn active is a wake: each is held with its own events until the
 * continuation run whose message names it adopts it.
 */
export function makeLumeTurns(context: LumeTurnsContext) {
  const { driver, emit } = context;
  let active: LumeTurn | undefined;
  let lastTurn: LumeTurn | undefined;
  let lifecycle: TurnLifecycle | undefined;
  let runningTurnId: string | undefined;
  const wakes = new Map<string, LumeWake>();
  const queuedTurns = new Map<string, ReadonlyArray<string>>();
  const entryInputs = new Map<string, string>();

  const bind = Effect.fn("LumeTurns.bind")(function* (turn: LumeTurn, turnId: string) {
    if (turn.nativeId !== undefined) return;
    turn.nativeId = turnId;
    turn.providerTurn = { ...turn.providerTurn, nativeTurnRef: context.items.nativeRef(turnId) };
    yield* Deferred.succeed(turn.bound, turnId);
    yield* emit({
      type: "provider_turn.updated",
      driver,
      threadId: turn.input.threadId,
      providerTurn: turn.providerTurn,
    });
  });

  const opens = (turn: LumeTurn | undefined, entryIds: ReadonlyArray<string>) =>
    turn?.inputId !== undefined &&
    turn.nativeId === undefined &&
    entryIds.some((entryId) => entryInputs.get(entryId) === turn.inputId);

  const bindQueued = Effect.fn("LumeTurns.bindQueued")(function* () {
    const turn = active;
    if (!turn) return;
    for (const [turnId, entryIds] of queuedTurns)
      if (opens(turn, entryIds)) return yield* bind(turn, turnId);
  });

  const hold = Effect.fn("LumeTurns.hold")(function* (turnId: string) {
    const held: LumeWake = {
      nativeId: turnId,
      messageId: context.wakeMessageId(turnId),
      events: [],
    };
    wakes.set(turnId, held);
    const thread = context.thread();
    if (!thread?.appThreadId || !context.continuations) return;
    yield* context.continuations.offer({
      threadId: thread.appThreadId,
      providerThreadId: thread.id,
      driver,
      detail: null,
      messageId: held.messageId,
      dispatchIfCurrent: (dispatch) =>
        wakes.get(turnId) === held ? Effect.asSome(dispatch) : Effect.succeedNone,
      clearIfCurrent: () =>
        Effect.sync(() => {
          if (wakes.get(turnId) === held) wakes.delete(turnId);
        }),
    });
  });

  const claim = Effect.fn("LumeTurns.claim")(function* (turnId: string) {
    if (active && owns(active, turnId)) return;
    if (wakes.has(turnId)) return;
    // A turn queued behind T3's own runs first; its activity belongs to the waiting run.
    if (active) {
      active.joined.add(turnId);
      return;
    }
    yield* hold(turnId);
  });

  const onLifecycle = Effect.fn("LumeTurns.onLifecycle")(function* (incoming: TurnLifecycle) {
    const previous = lifecycle;
    if (!acceptsTurnLifecycle(previous, incoming)) return;
    lifecycle = incoming;
    const { turnId, state } = incoming;
    const entryIds = incoming.inputs?.pendingEntryIds ?? [];
    if (state === "queued") {
      queuedTurns.set(turnId, entryIds);
      return yield* bindQueued();
    }
    queuedTurns.delete(turnId);
    if (state === "done" && runningTurnId === turnId) runningTurnId = undefined;
    // A waiting turn ended its run; only running again makes it the one T3 shows.
    if (state !== "running") return;
    if (previous?.turnId === turnId && previous.state === "running") return;
    if (active && opens(active, entryIds)) yield* bind(active, turnId);
    runningTurnId = turnId;
    yield* claim(turnId);
  });

  const onPendingInputs = Effect.fn("LumeTurns.onPendingInputs")(function* (
    inputs: ReadonlyArray<PendingInputSnapshot>,
  ) {
    for (const pending of inputs)
      if (pending.inputId !== undefined) entryInputs.set(pending.id, pending.inputId);
    yield* bindQueued();
  });

  /** The T3 turn a turn-scoped event belongs to; a wake's events are held for its run instead. */
  const route = (event: ObservedSessionEvent) => {
    if (runningTurnId === undefined) return undefined;
    if (active && owns(active, runningTurnId)) return { turn: active, turnId: runningTurnId };
    wakes.get(runningTurnId)?.events.push(event);
    return undefined;
  };

  /**
   * Takes the state lume reported when T3 attached, before any event that followed it. A turn
   * running then becomes a wake that starts with what it had already streamed.
   */
  const seed = Effect.fn("LumeTurns.seed")(function* (live: LiveStateSnapshot) {
    lifecycle = undefined;
    runningTurnId = undefined;
    queuedTurns.clear();
    for (const input of live.pendingInputs ?? [])
      if (input.inputId !== undefined) entryInputs.set(input.id, input.inputId);
    if (live.turnLifecycle) yield* onLifecycle(live.turnLifecycle);
    if (runningTurnId !== undefined)
      wakes.get(runningTurnId)?.events.push(...liveStateEvents(live));
  });

  /** Removes and returns the wake `messageId` names, for the continuation run adopting it. */
  const adopt = (messageId: MessageId) => {
    const wake = [...wakes.values()].find((candidate) => candidate.messageId === messageId);
    if (wake) wakes.delete(wake.nativeId);
    return wake;
  };

  /** Removes and returns the wake still running, which a T3 turn starting now absorbs. */
  const takeRunning = () => {
    const wake = runningTurnId === undefined ? undefined : wakes.get(runningTurnId);
    if (wake) wakes.delete(wake.nativeId);
    return wake;
  };

  return {
    get active() {
      return active;
    },
    get lastTurn() {
      return lastTurn;
    },
    get wakeCount() {
      return wakes.size;
    },
    begin: (turn: LumeTurn) => {
      active = turn;
    },
    end: (turn: LumeTurn) => {
      lastTurn = turn;
      active = undefined;
    },
    inputFor: (entryId: string) => entryInputs.get(entryId),
    bind,
    onLifecycle,
    onPendingInputs,
    route,
    seed,
    adopt,
    takeRunning,
    clearWakes: () => wakes.clear(),
  };
}

export type LumeTurns = ReturnType<typeof makeLumeTurns>;
