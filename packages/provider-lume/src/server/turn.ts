import type {
  CompactionPart,
  InputPart,
  LinkedRunView,
  LiveThinking,
  NoticePart,
  ReasoningPart,
  TextPart,
  ToolPart,
  TurnView,
  WaitPart,
} from "@repo/transcript";
import type {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeSubagentConversationArtifacts } from "@t3tools/provider-core/server/subagentProjection";
import type { LumeCallOutput } from "./callOutput.ts";
import { lumeInputRows, lumeOwnInput, type LumeThreadOf, lumeToolStatus } from "./projection.ts";
import { lumeToolItem } from "./tools.ts";

/** One lume run as a T3 turn shows it: a transcript turn's own run or a run linked to it. */
export type LumeRun = TurnView | LinkedRunView;

/**
 * The run a T3 turn shows: the turn of the input T3 sent under `key`, a transcript turn T3 did
 * not send (another client's prompt, a compaction), or a run that carried a released Call's late
 * result back to the turn `turn`.
 */
export type LumeSource =
  | { readonly kind: "sent"; readonly key: string; readonly compact?: boolean }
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
  readonly senderThreadId?: ThreadId;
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
  readonly recordedTiming?: { readonly start: DateTime.Utc; readonly end: DateTime.Utc };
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
  readonly input: Pick<
    ProviderAdapter.ProviderAdapterTurnInput,
    "appThread" | "threadId" | "runId" | "runOrdinal" | "rootNodeId"
  > &
    Partial<Pick<ProviderAdapter.ProviderAdapterTurnInput, "runtimePolicy">>;
  readonly source: LumeSource;
  readonly done: Deferred.Deferred<void>;
  providerTurn: OrchestrationV2ProviderTurn;
  /** Set while lume holds the run, a new object per hold. */
  hold: object | undefined;
  /** T3's Stop: asked for until lume took it. */
  stop: "asked" | "taken" | undefined;
  /** The steers sent into it that T3 was not told the end of; undefined once it takes no more. */
  steers: Set<LumeSteer> | undefined;
}

/** What lume answers for an input sent to it: `unknown` while it could not be asked. */
export type LumeReceipt =
  | { readonly status: "admitted" }
  | { readonly status: "refused" | "absent" | "unknown"; readonly reason: string };

/** A message sent into a running turn. */
export interface LumeSteer {
  readonly args: ProviderAdapter.ProviderAdapterSteerInput;
  readonly receipt: Deferred.Deferred<LumeReceipt>;
}

export interface LumeItemContext<T extends LumeItemTurn = LumeTurn> {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>;
  /** The lume Session that item identities are scoped to. */
  readonly sessionId: () => string;
  /** Shows the child Sessions a tool Call of the turn's run started or continued. */
  readonly showChildren: (turn: T, part: ToolPart) => Effect.Effect<void>;
  /** The thread that shows a lume Session, when it is this thread's or one of its agents'. */
  readonly threadOf: LumeThreadOf;
  /** Shows a wait of the turn's run, in its place among the run's parts. */
  readonly wait: (turn: T, part: WaitPart) => Effect.Effect<void>;
  /** Shows the rows of the run's tool Calls, and what commands write while they run. */
  readonly output: Pick<LumeCallOutput, "show" | "grew">;
}

/** The key the row of a run's opening input, or of one that joined it, is kept under. */
const inputKey = (id: string, index: number) => `input:${id}:${index}`;

/** The key a turn's `shown` keeps the input that opened its run under, beside the run's parts. */
export const OPENING_INPUT = "opening-input";

const sameText = (shown: TextPart | undefined, part: TextPart) =>
  shown?.text === part.text && shown.streaming === part.streaming;

/** Whether `part` differs from what was `shown` of it only in how much its Call wrote. */
const onlyGrew = (shown: ToolPart | undefined, part: ToolPart) =>
  shown !== undefined &&
  [...new Set([...Object.keys(shown), ...Object.keys(part)])].every(
    (field) =>
      field === "outputBytes" || shown[field as keyof ToolPart] === part[field as keyof ToolPart],
  );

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
    recordedAt?: DateTime.Utc,
  ) {
    const send = Effect.fnUntraced(function* (next: OrchestrationV2TurnItemStatus) {
      const time = recordedAt ?? (yield* DateTime.now);
      const base = baseItem(turn, key, time);
      const completedAt = next === "running" ? null : time;
      yield* write(base, next, completedAt);
    });
    if (status === "running") turn.open.set(key, send);
    else turn.open.delete(key);
    yield* send(status);
  });

  /** The inputs shown as notices, by a sender no thread shows yet. */
  const unlinked = new Map<string, Array<readonly [T, TurnView | InputPart]>>();

  const input = Effect.fnUntraced(function* (turn: T, source: TurnView | InputPart) {
    const steer = "id" in source;
    for (const [index, row] of lumeInputRows(source, context.threadOf).entries()) {
      const key = inputKey(steer ? source.id : source.item, index);
      const time = (steer ? undefined : turn.recordedTiming?.start) ?? (yield* DateTime.now);
      const base = {
        ...baseItem(turn, key, time),
        status: "completed" as const,
        title: null,
        completedAt: time,
      };
      if (row.kind === "source") {
        if (source.kind === "input")
          unlinked.set(source.from, [...(unlinked.get(source.from) ?? []), [turn, source]]);
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: { ...base, type: "system_notice", message: row.text },
        });
        continue;
      }
      const messageId = idAllocator.derive.messageFromProviderItem({
        driver,
        nativeItemId: itemIdentity(turn, key),
      });
      const senderThreadId =
        row.kind === "agent"
          ? row.senderThreadId
          : row.kind === "task" && base.runId === null
            ? turn.place.senderThreadId
            : undefined;
      const sender = senderThreadId === undefined ? {} : { senderThreadId };
      if (row.kind === "task" && base.runId === null) {
        const { message, turnItem } = makeSubagentConversationArtifacts({
          messageId,
          turnItemId: base.id,
          threadId: base.threadId,
          rootNodeId: turn.place.rootNodeId,
          ...sender,
          providerThreadId: base.providerThreadId,
          providerTurnId: base.providerTurnId,
          nativeItemRef: base.nativeItemRef,
          role: "user",
          text: row.text,
          ordinal: base.ordinal,
          now: time,
        });
        yield* emit({ type: "message.updated", driver, message });
        yield* emit({ type: "turn_item.updated", driver, turnItem });
        continue;
      }
      const fields = {
        ...sender,
        createdBy: row.kind === "user" ? ("user" as const) : ("agent" as const),
        creationSource: "provider" as const,
        text: row.text,
        attachments: [],
      };
      yield* emit({
        type: "message.updated",
        driver,
        message: {
          ...fields,
          id: messageId,
          threadId: base.threadId,
          runId: base.runId,
          nodeId: turn.place.rootNodeId,
          role: "user",
          streaming: false,
          createdAt: time,
          updatedAt: time,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...base,
          ...fields,
          nodeId: turn.place.rootNodeId,
          type: "user_message",
          messageId,
          inputIntent: steer ? "steer" : "turn_start",
        },
      });
    }
  });

  /** Shows the messages of Session `sessionId` as its own, now that a thread shows it. */
  const link = Effect.fnUntraced(function* (sessionId: string) {
    const waiting = unlinked.get(sessionId) ?? [];
    unlinked.delete(sessionId);
    for (const [turn, source] of waiting) yield* input(turn, source);
  });

  const text = (turn: LumeItemTurn, part: TextPart, recordedAt?: DateTime.Utc) => {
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
      recordedAt,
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
        const recorded = part.yielded && status !== "running";
        const fields = {
          ...base,
          status,
          title: part.tool ?? "tool",
          startedAt:
            recorded && part.startedAt ? DateTime.makeUnsafe(part.startedAt) : base.startedAt,
          completedAt: recorded && part.endedAt ? DateTime.makeUnsafe(part.endedAt) : completedAt,
        };
        const turnItem = lumeToolItem(part, fields);
        yield* publishNode(turn, fields, "tool_call", status, fields.completedAt);
        yield* context.output.show(context.sessionId(), part.id, turnItem);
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

  /** What the host tells the reader of a run, such as the model it moved to. */
  const notice = Effect.fnUntraced(function* (turn: LumeItemTurn, part: NoticePart) {
    const time = yield* DateTime.now;
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...baseItem(turn, `notice:${part.id}`, time),
        status: "completed",
        title: null,
        completedAt: time,
        type: "system_notice",
        message: part.text,
      },
    });
  });

  /** What T3 itself warns the reader of. */
  const warn = Effect.fnUntraced(function* (turn: LumeItemTurn, id: string, message: string) {
    const time = yield* DateTime.now;
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...baseItem(turn, `warning:${id}`, time),
        status: "completed",
        title: null,
        completedAt: time,
        type: "system_notice",
        level: "warning",
        message,
      },
    });
  });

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
      if (part === undefined) continue;
      const key = `${part.kind}:${part.id}`;
      const shown = turn.shown.get(key);
      if (shown === part) continue;
      turn.shown.set(key, part);
      switch (part.kind) {
        case "input":
          if (turn.place.runId === null || !lumeOwnInput(part.key)) yield* input(turn, part);
          break;
        case "text":
          if (part.text === "") break;
          yield* projectThinking(
            turn,
            thinking.filter((live) => live.text === part.id && live.after !== true),
          );
          // A run's end changes its texts only in fields T3 does not show.
          // Text parts have no timestamp; the recorded run end bounds a replayed answer.
          if (!sameText(shown as TextPart | undefined, part))
            yield* text(turn, part, before === undefined ? turn.recordedTiming?.end : undefined);
          break;
        case "reasoning":
          if (part.text !== "") yield* reasoning(turn, part, false);
          break;
        case "tool":
          if (onlyGrew(shown as ToolPart | undefined, part)) {
            yield* context.output.grew(
              idAllocator.derive.turnItemFromProviderItem({
                driver,
                nativeItemId: itemIdentity(turn, key),
              }),
            );
            break;
          }
          yield* tool(turn, part);
          yield* context.showChildren(turn, part);
          break;
        case "compaction":
          // A manual request reports this same edit with token counts in its result.
          if (!("kind" in view && view.kind === "compact")) yield* compaction(turn, part);
          break;
        case "wait":
          yield* context.wait(turn, part);
          break;
        case "notice":
          yield* notice(turn, part);
          break;
        // Deliveries (agent reports) and switches are not shown.
      }
    }
    yield* projectThinking(turn, thinking);
    // A compact request runs as a turn of its own, whose result says what it saved.
    const result = "compaction" in view ? view.compaction : undefined;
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

  /**
   * Marks what `items`, stored by a turn that ended in T3, show of `run` as shown, so `turn` shows
   * the rest. An item that turn left unfinished is shown again, unless its Call was cancelled.
   */
  const passOver = (turn: T, run: LumeRun, stored: ReadonlyArray<OrchestrationV2TurnItem>) => {
    const statuses = new Map<string, Set<OrchestrationV2TurnItemStatus>>();
    for (const { nativeItemRef, status } of stored) {
      if (nativeItemRef?.nativeId == null) continue;
      statuses.set(
        nativeItemRef.nativeId,
        (statuses.get(nativeItemRef.nativeId) ?? new Set()).add(status),
      );
    }
    const isStored = (key: string) => {
      const seen = statuses.get(key);
      return seen !== undefined && (seen.has("completed") || seen.has("failed"));
    };
    for (const part of run.parts) {
      const key = `${part.kind}:${part.id}`;
      const shown =
        part.kind === "input"
          ? isStored(inputKey(part.id, 0))
          : isStored(key) ||
            (part.kind === "tool" &&
              part.status === "cancelled" &&
              statuses.get(key)?.has("interrupted") === true);
      if (shown) turn.shown.set(key, part);
    }
    if (isStored(inputKey(run.item, 0))) turn.shown.set(OPENING_INPUT, run);
    const result = "compaction" in run ? run.compaction : undefined;
    if (result !== undefined && isStored("compaction:result"))
      turn.shown.set("compaction:result", result);
  };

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

  return { nativeRef, baseItem, input, warn, link, passOver, project, settle, abandon };
}

export type LumeTurnItems<T extends LumeItemTurn = LumeTurn> = ReturnType<
  typeof makeLumeTurnItems<T>
>;
