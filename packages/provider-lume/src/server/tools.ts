import type { BackgroundCallSnapshot, ObservedSessionEvent } from "@repo/protocol";
import type { OrchestrationV2TurnItemStatus } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { lumeToolInput, lumeValueText } from "./projection.ts";
import type { LumeItemContext, LumeTurn, LumeTurnItems, ToolCall } from "./turn.ts";

type SessionEventOf<T extends ObservedSessionEvent["type"]> = Extract<
  ObservedSessionEvent,
  { readonly type: T }
>;

const CALL_END_STATUS = {
  completed: "completed",
  failed: "failed",
  killed: "interrupted",
  lost: "failed",
} as const satisfies Record<SessionEventOf<"call_end">["status"], OrchestrationV2TurnItemStatus>;

export interface LumeToolContext extends Pick<LumeItemContext, "driver" | "emit"> {
  readonly items: Pick<LumeTurnItems, "baseItem" | "publishNode">;
  /** Opens the executor children a call started. */
  readonly onLink: (
    turn: LumeTurn,
    tool: ToolCall,
    childIds: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
}

/**
 * Tool rows and the background calls behind them. A call lume sends to the background keeps its
 * row running past its turn's end, until the call's own `call_end` settles it.
 */
export function makeLumeTools(context: LumeToolContext) {
  // Tool updates stream with the call's output, so these helpers stay untraced.
  const { driver, emit, items } = context;
  /** Live background calls by call id; one seen only in the attach snapshot has no row. */
  const calls = new Map<string, { readonly toolCallId?: string; readonly toolName: string }>();
  /** Rows of calls sent to the background, by tool call id. */
  const parked = new Map<string, { readonly turn: LumeTurn; readonly tool: ToolCall }>();
  /** Ends that arrived before their call's row was parked. */
  const ended = new Map<string, OrchestrationV2TurnItemStatus>();

  const publish = Effect.fnUntraced(function* (turn: LumeTurn, tool: ToolCall) {
    const time = yield* DateTime.now;
    const base = items.baseItem(turn, tool.key, time);
    yield* items.publishNode(turn, base, "tool_call", tool.status, tool.completedAt);
    const shared = {
      ...base,
      status: tool.status,
      title: tool.toolName,
      completedAt: tool.completedAt,
    };
    if (tool.toolName === "bash") {
      const command = Predicate.isObject(tool.input) ? tool.input["command"] : undefined;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...shared,
          type: "command_execution",
          input: typeof command === "string" ? command : "",
          ...(tool.output === undefined ? {} : { output: tool.output }),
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
        ...mcpToolPresentation({ toolName: tool.toolName }),
        toolName: tool.toolName,
        input: tool.input ?? {},
        ...(tool.output === undefined ? {} : { output: tool.output }),
      },
    });
  });

  const settle = Effect.fnUntraced(function* (
    turn: LumeTurn,
    tool: ToolCall,
    status: OrchestrationV2TurnItemStatus,
  ) {
    tool.status = status;
    tool.completedAt = yield* DateTime.now;
    yield* publish(turn, tool);
  });

  /** Applies a tool event to `turn`; false when the event is not one. */
  const apply = Effect.fnUntraced(function* (turn: LumeTurn, event: ObservedSessionEvent) {
    if (
      event.type !== "tool_start" &&
      event.type !== "tool_update" &&
      event.type !== "tool_end" &&
      event.type !== "tool_link"
    )
      return false;
    const tool = turn.tools.get(event.toolCallId) ?? {
      key: `tool:${event.toolCallId}`,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: undefined,
      output: undefined,
      status: "running" as const,
      completedAt: null,
    };
    turn.tools.set(event.toolCallId, tool);
    switch (event.type) {
      case "tool_link":
        yield* context.onLink(turn, tool, event.childSessionIds);
        return true;
      case "tool_start":
        tool.input = lumeToolInput(event.input) ?? tool.input;
        break;
      case "tool_update":
        tool.input = lumeToolInput(event.input) ?? tool.input;
        // lume shows a running call's latest chunk, not their concatenation.
        tool.output = lumeValueText(event.partial) ?? tool.output;
        break;
      case "tool_end": {
        tool.output = lumeValueText(event.outcome.output) ?? tool.output;
        if (event.outcome.status === "background") {
          parked.set(tool.toolCallId, { turn, tool });
          const status = ended.get(tool.toolCallId);
          ended.delete(tool.toolCallId);
          if (status === undefined) break;
          parked.delete(tool.toolCallId);
          yield* settle(turn, tool, status);
          return true;
        }
        yield* settle(
          turn,
          tool,
          !event.outcome.isError
            ? "completed"
            : turn.interruptRequested || event.outcome.status === "aborted"
              ? "interrupted"
              : "failed",
        );
        return true;
      }
    }
    yield* publish(turn, tool);
    return true;
  });

  /** Settles the rows `turn` leaves running when it ends, except calls lume still runs. */
  const settleTurn = Effect.fnUntraced(function* (
    turn: LumeTurn,
    status: OrchestrationV2TurnItemStatus,
  ) {
    for (const tool of turn.tools.values())
      if (tool.status === "running" && !parked.has(tool.toolCallId))
        yield* settle(turn, tool, status);
  });

  const callStarted = (event: SessionEventOf<"call_background">) => {
    calls.set(event.callId, { toolCallId: event.toolCallId, toolName: event.toolName });
  };

  /** Settles the call's row; false when T3 did not know the call. */
  const callEnded = Effect.fnUntraced(function* (event: SessionEventOf<"call_end">) {
    const call = calls.get(event.callId);
    calls.delete(event.callId);
    const status = CALL_END_STATUS[event.status];
    const row = parked.get(event.toolCallId);
    if (row) {
      parked.delete(event.toolCallId);
      yield* settle(row.turn, row.tool, status);
    } else if (call?.toolCallId !== undefined) ended.set(event.toolCallId, status);
    return call !== undefined;
  });

  /**
   * Settles the rows of calls T3 can no longer see end, and forgets every live call; lume keeps
   * running them, and a reconnect reads them back from its snapshot.
   */
  const lose = Effect.fnUntraced(function* () {
    for (const { turn, tool } of parked.values()) yield* settle(turn, tool, "failed");
    parked.clear();
    ended.clear();
    calls.clear();
  });

  /** Replaces the live calls with an attach snapshot's. */
  const seed = (snapshots: ReadonlyArray<BackgroundCallSnapshot>) => {
    calls.clear();
    for (const call of snapshots) calls.set(call.callId, { toolName: call.toolName });
  };

  const tasks = () =>
    [...calls].map(([callId, call]) => ({
      taskId: callId,
      kind: "background_task" as const,
      description: call.toolName,
    }));

  return {
    apply,
    settleTurn,
    callStarted,
    callEnded,
    lose,
    seed,
    tasks,
    get running() {
      return calls.size;
    },
  };
}

export type LumeTools = ReturnType<typeof makeLumeTools>;
