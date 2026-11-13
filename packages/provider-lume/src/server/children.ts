import type { ObservedSessionEvent, SessionEntry } from "@repo/protocol";
import type {
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2TurnItemStatus,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import { lumeEntryMessage, lumeTurnOutcome } from "./projection.ts";
import {
  terminalStatus,
  type LumeItemContext,
  type LumeTurn,
  type LumeTurnItems,
  type ToolCall,
} from "./turn.ts";

export interface LumeChild {
  readonly sessionId: string;
  readonly turn: LumeTurn;
  readonly key: string;
  readonly childThreadId: ThreadId;
  readonly appThread: OrchestrationV2AppThread;
  readonly rootNodeId: NodeId;
  readonly title: string;
  readonly startedAt: DateTime.Utc;
  prompt: string;
  promptPublished: boolean;
  result: string | null;
  status: OrchestrationV2TurnItemStatus;
  completedAt: DateTime.Utc | null;
}

export interface LumeChildContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly items: Pick<LumeTurnItems, "baseItem" | "nativeRef">;
  /** Starts observing a child Session; its events come back through `apply`. */
  readonly observe: (childId: string) => Effect.Effect<void>;
  /** Called when a child starts or settles, which changes the thread's background work. */
  readonly changed: () => Effect.Effect<void>;
}

const toolPrompt = (input: unknown) => {
  if (!Predicate.isObject(input)) return "";
  for (const key of ["prompt", "task", "objective", "message"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
};

/**
 * Executor children: Sessions a lume tool call starts, each shown as a subagent of the turn that
 * started it and as a child thread with its prompt and result. Updates go to that turn even after
 * it ended.
 */
export function makeLumeChildren(context: LumeChildContext) {
  const { driver, idAllocator, emit, items } = context;
  const children = new Map<string, LumeChild>();

  const publishRoot = (child: LumeChild, time: DateTime.Utc) =>
    emit({
      type: "node.updated",
      driver,
      node: {
        id: child.rootNodeId,
        threadId: child.childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: child.rootNodeId,
        kind: "root_turn",
        status: child.status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: items.nativeRef(child.sessionId),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: child.startedAt,
        completedAt: child.status === "running" ? null : time,
      },
    });

  const publishMessage = Effect.fn("LumeChildren.publishMessage")(function* (
    child: LumeChild,
    role: "user" | "assistant",
    text: string,
    time: DateTime.Utc,
  ) {
    const identity = `${context.instanceId}:child:${child.sessionId}:${role}`;
    const artifacts = makeSubagentConversationArtifacts({
      messageId: idAllocator.derive.messageFromProviderItem({ driver, nativeItemId: identity }),
      ...(role === "user" ? { senderThreadId: child.turn.input.threadId } : {}),
      turnItemId: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: identity }),
      threadId: child.childThreadId,
      rootNodeId: child.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: items.nativeRef(child.sessionId),
      role,
      text,
      ordinal: role === "user" ? 1 : 2,
      now: time,
    });
    yield* emit({ type: "message.updated", driver, message: artifacts.message });
    yield* emit({ type: "turn_item.updated", driver, turnItem: artifacts.turnItem });
  });

  const publish = Effect.fn("LumeChildren.publish")(function* (child: LumeChild) {
    const time = yield* DateTime.now;
    const turn = child.turn;
    const base = items.baseItem(turn, child.key, time);
    const ref = items.nativeRef(child.sessionId);
    yield* emit({
      type: "subagent.updated",
      driver,
      subagent: {
        id: base.nodeId,
        threadId: base.threadId,
        runId: base.runId,
        parentNodeId: turn.input.rootNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId: context.instanceId,
        providerThreadId: base.providerThreadId,
        childThreadId: child.childThreadId,
        nativeTaskRef: ref,
        prompt: child.prompt,
        title: child.title,
        model: null,
        status: child.status,
        result: child.result,
        startedAt: child.startedAt,
        completedAt: child.completedAt,
        updatedAt: time,
      },
    });
    yield* emit({
      type: "node.updated",
      driver,
      node: {
        id: base.nodeId,
        threadId: base.threadId,
        runId: base.runId,
        parentNodeId: turn.input.rootNodeId,
        rootNodeId: turn.input.rootNodeId,
        kind: "subagent",
        status: child.status,
        countsForRun: false,
        providerThreadId: base.providerThreadId,
        providerTurnId: base.providerTurnId,
        nativeItemRef: ref,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: child.startedAt,
        completedAt: child.completedAt,
      },
    });
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        nativeItemRef: ref,
        type: "subagent",
        status: child.status,
        title: child.title,
        startedAt: child.startedAt,
        completedAt: child.completedAt,
        subagentId: base.nodeId,
        origin: "provider_native",
        driver,
        providerInstanceId: context.instanceId,
        childThreadId: child.childThreadId,
        prompt: child.prompt,
        result: child.result,
      },
    });
    yield* publishRoot(child, time);
  });

  const settle = Effect.fn("LumeChildren.settle")(function* (
    child: LumeChild,
    status: OrchestrationV2TurnItemStatus,
    result: string | null,
  ) {
    const time = yield* DateTime.now;
    child.status = status;
    child.completedAt = status === "running" ? null : time;
    if (result !== null && result.trim() !== "" && child.result !== result) {
      child.result = result;
      yield* publishMessage(child, "assistant", result, time);
    }
    yield* publish(child);
    yield* context.changed();
  });

  /** Publishes the child's prompt from its first user entry. */
  const record = Effect.fn("LumeChildren.record")(function* (
    child: LumeChild,
    entry: SessionEntry,
  ) {
    const message = lumeEntryMessage(entry);
    if (message?.role !== "user" || child.promptPublished) return;
    child.promptPublished = true;
    child.prompt = message.text;
    yield* publishMessage(child, "user", message.text, yield* DateTime.now);
    yield* publish(child);
  });

  const start = Effect.fn("LumeChildren.start")(function* (
    turn: LumeTurn,
    tool: ToolCall,
    childId: string,
  ) {
    if (children.has(childId)) return;
    const time = yield* DateTime.now;
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver,
      providerInstanceId: context.instanceId,
      nativeThreadId: childId,
    });
    const key = `${tool.key}:child:${childId}`;
    const prompt = toolPrompt(tool.input);
    const title = subagentThreadTitle({
      parentTitle: turn.input.appThread.title,
      prompt,
      title: null,
      ordinal: children.size + 1,
    });
    const appThread = makeSubagentChildThread({
      parentThread: turn.input.appThread,
      childThreadId,
      parentNodeId: items.baseItem(turn, key, time).nodeId,
      activeProviderThreadId: null,
      providerInstanceId: context.instanceId,
      modelSelection: turn.input.modelSelection,
      title,
      now: time,
      createdBy: "agent",
      creationSource: "provider",
    });
    const child: LumeChild = {
      sessionId: childId,
      turn,
      key,
      childThreadId,
      appThread,
      rootNodeId: idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: `${context.instanceId}:child:${childId}:thread-root`,
      }),
      title,
      startedAt: time,
      prompt,
      promptPublished: false,
      result: null,
      status: "running",
      completedAt: null,
    };
    children.set(childId, child);
    turn.hasSubagents = true;
    yield* emit({ type: "app_thread.created", driver, appThread });
    yield* publish(child);
    yield* context.changed();
    yield* context.observe(childId);
  });

  const apply = Effect.fn("LumeChildren.apply")(function* (
    child: LumeChild,
    event: ObservedSessionEvent,
  ) {
    switch (event.type) {
      case "entries_committed":
        return yield* record(child, event.entry);
      case "busy":
        if (child.status !== "running") yield* settle(child, "running", null);
        return;
      case "turn_end": {
        const outcome = lumeTurnOutcome(event);
        return yield* settle(
          child,
          terminalStatus(outcome.status),
          outcome.status === "failed" ? outcome.message : event.finalText,
        );
      }
    }
  });

  const running = () => [...children.values()].filter((child) => child.status === "running");

  const cancelRunning = Effect.fn("LumeChildren.cancelRunning")(function* () {
    for (const child of running()) yield* settle(child, "cancelled", null);
  });

  return {
    get: (sessionId: string) => children.get(sessionId),
    start,
    apply,
    record,
    running,
    cancelRunning,
  };
}
