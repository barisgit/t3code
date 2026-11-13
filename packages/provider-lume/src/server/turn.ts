import type { ObservedSessionEvent } from "@repo/protocol";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItemStatus,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { lumeStepContextTokens, type LumeTurnOutcome } from "./projection.ts";

export interface StreamedPart {
  readonly key: string;
  readonly kind: "text" | "reasoning";
  readonly responseId: string;
  text: string;
  done: boolean;
}

export interface ToolCall {
  readonly key: string;
  readonly toolCallId: string;
  readonly toolName: string;
  input: unknown;
  output: string | undefined;
  status: OrchestrationV2TurnItemStatus;
  completedAt: DateTime.Utc | null;
}

/** One T3 turn and the lume turns whose output it shows. */
export interface LumeTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  /** Stable across replays: T3's message id for a sent turn, lume's turn id for an adopted one. */
  readonly key: string;
  readonly inputId: string | undefined;
  readonly bound: Deferred.Deferred<string>;
  readonly done: Deferred.Deferred<void>;
  readonly joined: Set<string>;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  readonly parts: Map<string, StreamedPart>;
  readonly dirty: Set<string>;
  readonly tools: Map<string, ToolCall>;
  providerTurn: OrchestrationV2ProviderTurn;
  nativeId: string | undefined;
  nextOrdinal: number;
  flushScheduled: boolean;
  interruptRequested: boolean;
  compaction: { readonly key: string; summary: string | undefined } | undefined;
  contextTokens: number | undefined;
  hasSubagents: boolean;
}

export const owns = (turn: LumeTurn, turnId: string) =>
  turn.nativeId === turnId || turn.joined.has(turnId);

export const terminalStatus = (
  outcome: LumeTurnOutcome["status"],
): OrchestrationV2TurnItemStatus =>
  outcome === "completed" ? "completed" : outcome === "failed" ? "failed" : "interrupted";

export interface LumeItemContext {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  /** The lume Session that item identities are scoped to. */
  readonly sessionId: () => string;
  /** Publishes the turn's dirty parts soon; step and turn ends publish them at once. */
  readonly scheduleFlush: (turn: LumeTurn) => Effect.Effect<void>;
}

/**
 * Turn items for what one turn streams: assistant text, reasoning and compaction, each placed by
 * where it began. Every helper runs for streamed frames, so they stay untraced.
 */
export function makeLumeTurnItems(context: LumeItemContext) {
  const { driver, idAllocator, emit } = context;
  const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
  const itemIdentity = (turn: LumeTurn, key: string) =>
    `${context.instanceId}:${context.sessionId()}:${turn.key}:${key}`;

  const baseItem = (turn: LumeTurn, key: string, time: DateTime.Utc) => {
    if (!turn.ordinals.has(key)) turn.ordinals.set(key, turn.nextOrdinal++);
    if (!turn.started.has(key)) turn.started.set(key, time);
    const identity = itemIdentity(turn, key);
    return {
      id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: identity }),
      nodeId: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: identity }),
      threadId: turn.input.threadId,
      runId: turn.input.runId,
      providerThreadId: turn.input.providerThread.id,
      providerTurnId: turn.providerTurn.id,
      nativeItemRef: nativeRef(key),
      parentItemId: null,
      ordinal: turn.ordinals.get(key)!,
      startedAt: turn.started.get(key)!,
      updatedAt: time,
    };
  };

  const publishNode = (
    turn: LumeTurn,
    base: ReturnType<typeof baseItem>,
    kind: OrchestrationV2ExecutionNode["kind"],
    status: OrchestrationV2TurnItemStatus,
    completedAt: DateTime.Utc | null,
  ) =>
    emit({
      type: "node.updated",
      driver,
      node: {
        id: base.nodeId,
        threadId: base.threadId,
        runId: base.runId,
        parentNodeId: turn.input.rootNodeId,
        rootNodeId: turn.input.rootNodeId,
        kind,
        status,
        countsForRun: false,
        providerThreadId: base.providerThreadId,
        providerTurnId: base.providerTurnId,
        nativeItemRef: base.nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: base.startedAt,
        completedAt,
      },
    });

  const publishPart = Effect.fnUntraced(function* (
    turn: LumeTurn,
    part: StreamedPart,
    terminal?: OrchestrationV2TurnItemStatus,
  ) {
    const time = yield* DateTime.now;
    const base = baseItem(turn, part.key, time);
    const status = terminal ?? (part.done ? "completed" : "running");
    const streaming = status === "running";
    const completedAt = streaming ? null : time;
    yield* publishNode(
      turn,
      base,
      part.kind === "text" ? "assistant_message" : "reasoning",
      status,
      completedAt,
    );
    if (part.kind === "reasoning") {
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...base,
          status,
          title: null,
          completedAt,
          type: "reasoning",
          text: part.text,
          streaming,
        },
      });
      return;
    }
    const messageId = idAllocator.derive.messageFromProviderItem({
      driver,
      nativeItemId: itemIdentity(turn, part.key),
    });
    yield* emit({
      type: "message.updated",
      driver,
      message: {
        id: messageId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId: base.nodeId,
        role: "assistant",
        text: part.text,
        attachments: [],
        streaming,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: base.startedAt,
        updatedAt: time,
      },
    });
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        status,
        title: null,
        completedAt,
        type: "assistant_message",
        messageId,
        text: part.text,
        streaming,
      },
    });
  });

  const flushParts = Effect.fnUntraced(function* (turn: LumeTurn) {
    for (const key of turn.dirty) {
      const part = turn.parts.get(key);
      if (part) yield* publishPart(turn, part);
    }
    turn.dirty.clear();
  });

  const updatePart = Effect.fnUntraced(function* (
    turn: LumeTurn,
    kind: StreamedPart["kind"],
    source: { readonly responseId: string; readonly contentIndex: number },
    apply: (text: string) => string,
  ) {
    const key = `${source.responseId}:${kind}:${source.contentIndex}`;
    // The item's place is where it began streaming, whenever it is first published.
    if (!turn.parts.has(key)) baseItem(turn, key, yield* DateTime.now);
    const part = turn.parts.get(key) ?? {
      key,
      kind,
      responseId: source.responseId,
      text: "",
      done: false,
    };
    part.text = apply(part.text);
    turn.parts.set(key, part);
    turn.dirty.add(key);
    if (turn.flushScheduled) return;
    turn.flushScheduled = true;
    yield* context.scheduleFlush(turn);
  });

  const publishCompaction = Effect.fnUntraced(function* (
    turn: LumeTurn,
    status: OrchestrationV2TurnItemStatus,
  ) {
    const compaction = turn.compaction;
    if (!compaction) return;
    if (status !== "running") turn.compaction = undefined;
    const time = yield* DateTime.now;
    const base = baseItem(turn, compaction.key, time);
    const completedAt = status === "running" ? null : time;
    yield* publishNode(turn, base, "system", status, completedAt);
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        status,
        title: null,
        completedAt,
        type: "compaction",
        driver,
        ...(compaction.summary === undefined ? {} : { summary: compaction.summary }),
      },
    });
  });

  /** Settles everything the turn streamed when it ends with `status`. */
  const settle = Effect.fnUntraced(function* (
    turn: LumeTurn,
    status: OrchestrationV2TurnItemStatus,
  ) {
    turn.flushScheduled = false;
    for (const part of turn.parts.values()) {
      if (part.done && !turn.dirty.has(part.key)) continue;
      const wasDone = part.done;
      part.done = true;
      yield* publishPart(turn, part, wasDone ? "completed" : status);
    }
    turn.dirty.clear();
    if (turn.compaction) yield* publishCompaction(turn, status);
  });

  /** Applies a streamed-content event; false when the event is not one. */
  const apply = Effect.fnUntraced(function* (turn: LumeTurn, event: ObservedSessionEvent) {
    switch (event.type) {
      case "assistant_text_update":
      case "assistant_reasoning_update":
        yield* updatePart(
          turn,
          event.type === "assistant_text_update" ? "text" : "reasoning",
          event,
          () => event.textSnapshot,
        );
        return true;
      case "assistant_text_append":
      case "assistant_reasoning_append":
        yield* updatePart(
          turn,
          event.type === "assistant_text_append" ? "text" : "reasoning",
          event,
          (text) => text.slice(0, event.offset) + event.text,
        );
        return true;
      case "step_end": {
        for (const part of turn.parts.values())
          if (part.responseId === event.responseId && !part.done) {
            part.done = true;
            turn.dirty.add(part.key);
          }
        yield* flushParts(turn);
        const contextTokens = lumeStepContextTokens(event.usage);
        if (contextTokens !== undefined) turn.contextTokens = contextTokens;
        return true;
      }
      case "compaction_start":
        turn.compaction = {
          key: `compaction:${event.entryId ?? turn.nextOrdinal}`,
          summary: undefined,
        };
        yield* publishCompaction(turn, "running");
        return true;
      case "compaction_summary_update":
        if (!turn.compaction) return true;
        turn.compaction.summary = event.summary.text;
        yield* publishCompaction(turn, "running");
        return true;
      case "compaction_end":
        yield* publishCompaction(
          turn,
          event.outcome === "completed"
            ? "completed"
            : event.outcome === "aborted"
              ? "interrupted"
              : "failed",
        );
        return true;
    }
    return false;
  });

  return { nativeRef, baseItem, publishNode, flushParts, settle, apply };
}

export type LumeTurnItems = ReturnType<typeof makeLumeTurnItems>;
