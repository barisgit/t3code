import type { SessionWatch } from "@repo/session-client";
import {
  transcript,
  type TranscriptView,
  transcriptView,
  type ToolPart,
  type TurnView,
} from "@repo/transcript";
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
import type { LumeLink } from "./connection.ts";
import { lumeInputText, lumeTurnOutcome } from "./projection.ts";
import type { LumeItemContext, LumeTurn, LumeTurnItems } from "./turn.ts";

interface LumeChild {
  readonly sessionId: string;
  readonly turn: LumeTurn;
  readonly key: string;
  readonly childThreadId: ThreadId;
  readonly appThread: OrchestrationV2AppThread;
  readonly rootNodeId: NodeId;
  readonly title: string;
  readonly startedAt: DateTime.Utc;
  readonly watch: SessionWatch<TranscriptView>;
  /** Whether its watch was given back, once it settled or its feed failed. */
  released: boolean;
  /** The child's transcript as last projected. */
  view: TranscriptView | undefined;
  prompt: string;
  promptShown: boolean;
  result: string | null;
  status: OrchestrationV2TurnItemStatus;
  completedAt: DateTime.Utc | null;
}

interface LumeChildContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly items: Pick<LumeTurnItems, "baseItem" | "nativeRef">;
  readonly link: LumeLink;
  /** Called after a child's transcript changed. */
  readonly onChange: () => void;
  /** Called when a child starts or settles, which changes the thread's background work. */
  readonly settled: () => Effect.Effect<void>;
}

/** The prompt a tool that starts an agent was given, from its input's usual fields. */
const stringOf = (input: unknown, keys: ReadonlyArray<string>) => {
  if (!Predicate.isObject(input)) return "";
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
};

/**
 * What the tool Call `part` asked of child `childId`: a tool that starts several agents takes one
 * entry of `run` per child, in the order it starts them; otherwise the input itself.
 */
const childRequest = (part: ToolPart, childId: string) => {
  const input = part.input;
  const run = Predicate.isObject(input) ? (input as Record<string, unknown>)["run"] : undefined;
  const entry = Array.isArray(run) ? run[(part.children ?? []).indexOf(childId)] : input;
  return {
    prompt: stringOf(entry, ["prompt", "task", "objective", "message"]),
    label: stringOf(entry, ["label"]),
  };
};

const TERMINAL = {
  completed: "completed",
  interrupted: "interrupted",
  cancelled: "cancelled",
  failed: "failed",
} as const satisfies Record<string, OrchestrationV2TurnItemStatus>;

/** What a child's transcript says of it: its first prompt, and how its latest turn stands. */
function childState(view: TranscriptView) {
  let first: TurnView | undefined;
  let last: TurnView | undefined;
  for (const turn of view.turns) {
    if (turn.kind !== "input") continue;
    first ??= turn;
    last = turn;
  }
  const prompt = first === undefined ? "" : lumeInputText(first.input);
  const outcome = last === undefined ? undefined : lumeTurnOutcome(last, false);
  if (last === undefined || outcome === undefined)
    return { prompt, status: "running" as const, result: null };
  const text = [...last.parts].flatMap((part) => (part.kind === "text" ? [part.text] : []));
  return {
    prompt,
    status: TERMINAL[outcome.status],
    result: outcome.status === "failed" ? outcome.message : text.join(""),
  };
}

/**
 * The child Sessions a run's tool Calls start, each shown as a subagent of the T3 turn whose run
 * started it and as a child thread with its prompt and result, read from its own transcript.
 * Updates go to that turn after it ended: a running subagent keeps its T3 run open.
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

  const publishMessage = Effect.fnUntraced(function* (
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

  const publish = Effect.fnUntraced(function* (child: LumeChild) {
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

  /** Shows a child Session the tool Call `part` of `turn`'s run started, once. */
  const start = Effect.fnUntraced(function* (turn: LumeTurn, part: ToolPart, childId: string) {
    if (children.has(childId)) return;
    const time = yield* DateTime.now;
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver,
      providerInstanceId: context.instanceId,
      nativeThreadId: childId,
    });
    const key = `tool:${part.id}:child:${childId}`;
    const { prompt, label } = childRequest(part, childId);
    const title = subagentThreadTitle({
      parentTitle: turn.input.appThread.title,
      prompt,
      title: label === "" ? null : label,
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
    const watch = context.link.link.session(childId).watch(transcript, transcriptView());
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
      watch,
      released: false,
      view: undefined,
      prompt,
      promptShown: false,
      result: null,
      status: "running",
      completedAt: null,
    };
    children.set(childId, child);
    yield* emit({ type: "app_thread.created", driver, appThread });
    yield* publish(child);
    yield* context.settled();
    watch.subscribe(context.onChange);
    watch.feed.subscribe(context.onChange);
    yield* project(child);
  });

  /** Stops following a child: T3 shows it as it last stood. */
  const release = (child: LumeChild) => {
    child.released = true;
    return Effect.promise(() => child.watch.close().catch(() => undefined));
  };

  /**
   * Brings a child up to its transcript: its prompt, then its status and result. A settled child,
   * or one whose feed failed, is released.
   */
  const project = Effect.fnUntraced(function* (child: LumeChild) {
    if (child.released) return;
    const feed = child.watch.feed.view;
    if (feed.state === "failed") {
      child.status = "failed";
      child.result = feed.error.message;
      child.completedAt = yield* DateTime.now;
      yield* publish(child);
      yield* context.settled();
      return yield* release(child);
    }
    const view = child.watch.view;
    if (view === child.view) return;
    child.view = view;
    const next = childState(view);
    const time = yield* DateTime.now;
    let changed = false;
    if (next.prompt !== "" && (!child.promptShown || next.prompt !== child.prompt)) {
      child.promptShown = true;
      child.prompt = next.prompt;
      yield* publishMessage(child, "user", next.prompt, time);
      changed = true;
    }
    if (next.result !== null && next.result.trim() !== "" && next.result !== child.result) {
      child.result = next.result;
      yield* publishMessage(child, "assistant", next.result, time);
      changed = true;
    }
    const moved = next.status !== child.status;
    if (moved) {
      child.status = next.status;
      child.completedAt = next.status === "running" ? null : time;
      changed = true;
    }
    if (changed) yield* publish(child);
    if (moved) yield* context.settled();
    if (child.status !== "running") yield* release(child);
  });

  /** Projects every child whose transcript changed. */
  const projectAll = Effect.fnUntraced(function* () {
    for (const child of children.values()) yield* project(child);
  });

  /** Ends the subagents T3 can no longer follow and stops watching every child. */
  const close = Effect.fnUntraced(function* () {
    for (const child of children.values()) {
      if (child.status === "running") {
        child.status = "interrupted";
        child.completedAt = yield* DateTime.now;
        yield* publish(child);
      }
      if (!child.released) yield* release(child);
    }
    children.clear();
  });

  return {
    start,
    project: projectAll,
    close,
    /** Whether a child T3 shows still runs. */
    get running() {
      return [...children.values()].some((child) => child.status === "running");
    },
  };
}
