import type {
  CompactionPart,
  LinkedRunView,
  LiveThinking,
  ReasoningPart,
  TextPart,
  ToolPart,
  TurnView,
  WaitPart,
} from "@repo/transcript";
import type {
  NodeId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItemStatus,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { lumeToolStatus } from "./projection.ts";
import { lumeToolItem } from "./tools.ts";

/** One lume run as a T3 turn shows it: a transcript turn's own run or a run linked to it. */
export type LumeRun = Pick<
  TurnView,
  "item" | "parts" | "state" | "failure" | "endedAt" | "usage" | "thinking"
> & { readonly kind?: TurnView["kind"]; readonly compaction?: TurnView["compaction"] };

/**
 * The run a T3 turn shows: the turn of the input T3 sent under `key`, a transcript turn T3 did
 * not send (another client's prompt, a compaction), or a run that carried a released Call's late
 * result back to the turn `turn`.
 */
export type LumeSource =
  | { readonly kind: "sent"; readonly key: string }
  | { readonly kind: "turn"; readonly item: string }
  | { readonly kind: "linked"; readonly turn: string; readonly item: string };

/** The run `source` names in transcript turn `view`, if it is that run's turn. */
export function lumeRunOf(source: LumeSource, view: TurnView): LumeRun | undefined {
  switch (source.kind) {
    case "sent":
      return view.key === source.key ? view : undefined;
    case "turn":
      return view.item === source.item ? view : undefined;
    case "linked":
      if (view.item !== source.turn) return undefined;
      for (const linked of view.linked as Iterable<LinkedRunView>)
        if (linked.item === source.item) return linked;
      return undefined;
  }
}

/**
 * Where a turn's items land: a T3 run's turn, or a subagent's child thread, whose items belong to
 * its root node and no run.
 */
export interface LumeItemPlace {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
}

/** What turn items need of a turn: where its items land and what of them was shown. */
export interface LumeItemTurn {
  /** Item identities derive from it: T3's message id, the run a wake adopted, or a child's turn. */
  readonly key: string;
  readonly place: LumeItemPlace;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  /** What each item was last published from, by item key: an unchanged source is not repeated. */
  readonly shown: Map<string, unknown>;
  /** Items still running, with how to publish them settled. */
  readonly open: Map<string, (status: OrchestrationV2TurnItemStatus) => Effect.Effect<void>>;
  /**
   * The open tool items whose Calls the run released, with each Call's id: they run on after the
   * turn ends, so the T3 run stays open until they settle.
   */
  readonly background: Map<string, string>;
  /** The run as last projected. */
  view: LumeRun | undefined;
  nextOrdinal: number;
}

/** One T3 turn and the lume run it shows. */
export interface LumeTurn extends LumeItemTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly source: LumeSource;
  readonly done: Deferred.Deferred<void>;
  providerTurn: OrchestrationV2ProviderTurn;
  interruptRequested: boolean;
}

export interface LumeItemContext<T extends LumeItemTurn = LumeTurn> {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  /** The lume Session that item identities are scoped to. */
  readonly sessionId: () => string;
  /** Shows a child Session a tool Call of the turn's run started. */
  readonly startChild: (turn: T, part: ToolPart, childId: string) => Effect.Effect<void>;
  /** Shows a wait of the turn's run, in its place among the run's parts. */
  readonly wait: (turn: T, part: WaitPart) => Effect.Effect<void>;
}

/**
 * Turn items for what one transcript turn shows: assistant text, reasoning (live while it streams,
 * then recorded under the same id) and tool calls, each placed where it first appeared. They run
 * for every view change, so they stay untraced.
 */
export function makeLumeTurnItems<T extends LumeItemTurn = LumeTurn>(context: LumeItemContext<T>) {
  const { driver, idAllocator, emit } = context;
  const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
  const itemIdentity = (turn: LumeItemTurn, key: string) =>
    `${context.instanceId}:${context.sessionId()}:${turn.key}:${key}`;

  const baseItem = (turn: LumeItemTurn, key: string, time: DateTime.Utc) => {
    if (!turn.ordinals.has(key)) turn.ordinals.set(key, turn.nextOrdinal++);
    if (!turn.started.has(key)) turn.started.set(key, time);
    const identity = itemIdentity(turn, key);
    return {
      id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: identity }),
      nodeId: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: identity }),
      threadId: turn.place.threadId,
      runId: turn.place.runId,
      providerThreadId: turn.place.providerThreadId,
      providerTurnId: turn.place.providerTurnId,
      nativeItemRef: nativeRef(key),
      parentItemId: null,
      ordinal: turn.ordinals.get(key)!,
      startedAt: turn.started.get(key)!,
      updatedAt: time,
    };
  };

  const publishNode = (
    turn: LumeItemTurn,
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
        parentNodeId: turn.place.rootNodeId,
        rootNodeId: turn.place.rootNodeId,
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

  /** Publishes one item; a running one is kept to settle with its turn. */
  const publish = Effect.fnUntraced(function* (
    turn: LumeItemTurn,
    key: string,
    status: OrchestrationV2TurnItemStatus,
    write: (
      base: ReturnType<typeof baseItem>,
      status: OrchestrationV2TurnItemStatus,
      completedAt: DateTime.Utc | null,
    ) => Effect.Effect<void>,
  ) {
    const send = Effect.fnUntraced(function* (next: OrchestrationV2TurnItemStatus) {
      const time = yield* DateTime.now;
      const base = baseItem(turn, key, time);
      const completedAt = next === "running" ? null : time;
      yield* write(base, next, completedAt);
    });
    if (status === "running") turn.open.set(key, send);
    else turn.open.delete(key);
    yield* send(status);
  });

  const text = (turn: LumeItemTurn, part: TextPart) => {
    const key = `text:${part.id}`;
    const messageId = idAllocator.derive.messageFromProviderItem({
      driver,
      nativeItemId: itemIdentity(turn, key),
    });
    return publish(
      turn,
      key,
      part.streaming ? "running" : "completed",
      (base, status, completedAt) =>
        Effect.gen(function* () {
          const streaming = status === "running";
          yield* publishNode(turn, base, "assistant_message", status, completedAt);
          yield* emit({
            type: "message.updated",
            driver,
            message: {
              id: messageId,
              threadId: turn.place.threadId,
              runId: turn.place.runId,
              nodeId: base.nodeId,
              role: "assistant",
              text: part.text,
              attachments: [],
              streaming,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: base.startedAt,
              updatedAt: base.updatedAt,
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
        }),
    );
  };

  const reasoning = (turn: LumeItemTurn, part: ReasoningPart, live: boolean) =>
    publish(
      turn,
      `reasoning:${part.id}`,
      live ? "running" : "completed",
      (base, status, completedAt) =>
        Effect.gen(function* () {
          yield* publishNode(turn, base, "reasoning", status, completedAt);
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
              streaming: status === "running",
            },
          });
        }),
    );

  const tool = (turn: LumeItemTurn, part: ToolPart) => {
    const key = `tool:${part.id}`;
    const status = lumeToolStatus(part.status);
    if (part.yielded === true && status === "running") turn.background.set(key, part.id);
    else turn.background.delete(key);
    return publish(turn, key, status, (base, status, completedAt) =>
      Effect.gen(function* () {
        yield* publishNode(turn, base, "tool_call", status, completedAt);
        const fields = { ...base, status, title: part.tool ?? "tool", completedAt };
        yield* emit({ type: "turn_item.updated", driver, turnItem: lumeToolItem(part, fields) });
      }),
    );
  };

  const compactionItem = (
    turn: LumeItemTurn,
    key: string,
    title: string | null,
    tokens: { readonly beforeTokenCount?: number; readonly afterTokenCount?: number },
  ) =>
    publish(turn, key, "completed", (base, status, completedAt) =>
      Effect.gen(function* () {
        yield* publishNode(turn, base, "system", status, completedAt);
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: { ...base, status, title, completedAt, type: "compaction", driver, ...tokens },
        });
      }),
    );

  /** A context edit the run's compaction recorded. */
  const compaction = (turn: LumeItemTurn, part: CompactionPart) =>
    compactionItem(turn, `compaction:${part.id}`, part.name ?? null, {});

  /**
   * Publishes what changed in `view` since the turn was last projected, in transcript order: live
   * thinking that stands before a text part comes before it.
   */
  const project = Effect.fnUntraced(function* (turn: T, view: LumeRun) {
    const thinking = view.thinking ?? [];
    const before = turn.view;
    turn.view = view;
    const changed =
      before === undefined
        ? Array.from({ length: view.parts.length }, (_, index) => index)
        : [...view.parts.changes(before.parts)];
    for (const index of changed) {
      const part = view.parts.at(index);
      if (part === undefined || turn.shown.get(`${part.kind}:${part.id}`) === part) continue;
      turn.shown.set(`${part.kind}:${part.id}`, part);
      switch (part.kind) {
        case "text":
          if (part.text === "") break;
          yield* projectThinking(
            turn,
            thinking.filter((live) => live.text === part.id && live.after !== true),
          );
          yield* text(turn, part);
          break;
        case "reasoning":
          if (part.text !== "") yield* reasoning(turn, part, false);
          break;
        case "tool":
          yield* tool(turn, part);
          for (const child of part.children ?? []) yield* context.startChild(turn, part, child);
          break;
        case "compaction":
          yield* compaction(turn, part);
          break;
        case "wait":
          yield* context.wait(turn, part);
          break;
        // Deliveries (agent reports) and switches are not shown.
      }
    }
    yield* projectThinking(turn, thinking);
    // A compact request runs as a turn of its own, whose result says what it saved.
    const result = view.compaction;
    if (result !== undefined && turn.shown.get("compaction:result") !== result) {
      turn.shown.set("compaction:result", result);
      yield* compactionItem(
        turn,
        "compaction:result",
        result.status === "compacted" ? null : "Nothing to compact",
        result.status === "compacted"
          ? { beforeTokenCount: result.tokensBefore, afterTokenCount: result.tokensAfter }
          : {},
      );
    }
  });

  // Live thinking streams beside the parts; once recorded, its part keeps the same id and wins.
  const projectThinking = Effect.fnUntraced(function* (
    turn: LumeItemTurn,
    thinking: ReadonlyArray<LiveThinking>,
  ) {
    for (const live of thinking) {
      const key = `reasoning:${live.part.id}`;
      if (turn.shown.has(key) && !(turn.shown.get(key) as { live?: true }).live) continue;
      const shown = turn.shown.get(key) as { readonly text?: string } | undefined;
      const text = live.part.text;
      if (text === "" || shown?.text === text) continue;
      turn.shown.set(key, { live: true, text });
      yield* reasoning(turn, live.part, true);
    }
  });

  /**
   * Settles every item the turn leaves running when it ends with `status`, except released Calls,
   * which run on and settle from later projections.
   */
  const settle = Effect.fnUntraced(function* (
    turn: LumeItemTurn,
    status: OrchestrationV2TurnItemStatus,
  ) {
    const open = [...turn.open].filter(([key]) => !turn.background.has(key));
    for (const [key, send] of open) {
      turn.open.delete(key);
      yield* send(status);
    }
  });

  /** Settles the released Calls too, once T3 can no longer follow them. */
  const abandon = Effect.fnUntraced(function* (
    turn: LumeItemTurn,
    status: OrchestrationV2TurnItemStatus,
  ) {
    turn.background.clear();
    yield* settle(turn, status);
  });

  return { nativeRef, baseItem, project, settle, abandon };
}

export type LumeTurnItems<T extends LumeItemTurn = LumeTurn> = ReturnType<
  typeof makeLumeTurnItems<T>
>;
