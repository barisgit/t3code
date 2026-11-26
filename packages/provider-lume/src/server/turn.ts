import type { AgentSession } from "@repo/session-model";
import type { LiveThinking, ReasoningPart, TextPart, ToolPart, TurnView } from "@repo/transcript";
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
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { lumeShellCommand, lumeToolOutput, lumeToolStatus } from "./projection.ts";

/** One T3 turn and the lume turn it shows: the input T3 sent under `sendKey`. */
export interface LumeTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  /** T3's message id, which item identities derive from. */
  readonly key: string;
  /** The key T3 sent the input under, which the transcript's turn carries. */
  readonly sendKey: string;
  readonly done: Deferred.Deferred<void>;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  /** What each item was last published from, by item key: an unchanged source is not repeated. */
  readonly shown: Map<string, unknown>;
  /** Items still running, with how to publish them settled. */
  readonly open: Map<string, (status: OrchestrationV2TurnItemStatus) => Effect.Effect<void>>;
  submission: ReturnType<AgentSession["send"]> | undefined;
  /** The transcript's turn as last projected. */
  view: TurnView | undefined;
  providerTurn: OrchestrationV2ProviderTurn;
  nextOrdinal: number;
  interruptRequested: boolean;
}

export interface LumeItemContext {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  /** The lume Session that item identities are scoped to. */
  readonly sessionId: () => string;
}

/**
 * Turn items for what one transcript turn shows: assistant text, reasoning (live while it streams,
 * then recorded under the same id) and tool calls, each placed where it first appeared. They run
 * for every view change, so they stay untraced.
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

  /** Publishes one item; a running one is kept to settle with its turn. */
  const publish = Effect.fnUntraced(function* (
    turn: LumeTurn,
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

  const text = (turn: LumeTurn, part: TextPart) => {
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

  const reasoning = (turn: LumeTurn, part: ReasoningPart, live: boolean) =>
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

  const tool = (turn: LumeTurn, part: ToolPart) =>
    publish(turn, `tool:${part.id}`, lumeToolStatus(part.status), (base, status, completedAt) =>
      Effect.gen(function* () {
        yield* publishNode(turn, base, "tool_call", status, completedAt);
        const name = part.tool ?? "tool";
        const output = lumeToolOutput(part);
        const shared = { ...base, status, title: name, completedAt };
        // lume declares tool facts (`ToolFactsOf`) T3 could read (`ToolFactsOf`) instead of its name.
        if (name === "bash") {
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...shared,
              type: "command_execution",
              input: lumeShellCommand(part.input),
              ...(output === undefined ? {} : { output }),
            },
          });
          return;
        }
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...shared,
            type: "dynamic_tool",
            ...mcpToolPresentation({ toolName: name }),
            toolName: name,
            input: part.input ?? {},
            ...(output === undefined ? {} : { output }),
          },
        });
      }),
    );

  /** Publishes what changed in `view` since the turn was last projected. */
  const project = Effect.fnUntraced(function* (turn: LumeTurn, view: TurnView) {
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
          if (part.text !== "") yield* text(turn, part);
          break;
        case "reasoning":
          if (part.text !== "") yield* reasoning(turn, part, false);
          break;
        case "tool":
          yield* tool(turn, part);
          break;
        // Waits (questions and approvals), deliveries (agent reports), switches and compaction
        // are not ported.
      }
    }
    yield* projectThinking(turn, view.thinking ?? []);
  });

  // Live thinking streams beside the parts; once recorded, its part keeps the same id and wins.
  const projectThinking = Effect.fnUntraced(function* (
    turn: LumeTurn,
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

  /** Settles every item the turn leaves running when it ends with `status`. */
  const settle = Effect.fnUntraced(function* (
    turn: LumeTurn,
    status: OrchestrationV2TurnItemStatus,
  ) {
    const open = [...turn.open.values()];
    turn.open.clear();
    for (const send of open) yield* send(status);
  });

  return { nativeRef, project, settle };
}

export type LumeTurnItems = ReturnType<typeof makeLumeTurnItems>;
