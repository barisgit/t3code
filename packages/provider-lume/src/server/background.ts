import type { AgentSession } from "@repo/session-model";
import type { ToolPart } from "@repo/transcript";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import { lumeCall, lumeProtocolError } from "./errors.ts";
import { lumeShellCommand } from "./projection.ts";

/** The id T3 knows a Call by: its tool row's native id, so T3 reads the row and the task as one. */
const TASK_PREFIX = "tool:";

/** Cancels the one Call `taskId` names, with what it started; its run and the Session go on. */
export const stopLumeTask = Effect.fn("stopLumeTask")(function* (
  session: () => Promise<AgentSession>,
  taskId: string,
) {
  const outcome = taskId.startsWith(TASK_PREFIX)
    ? yield* lumeCall("session.cancelCall", async () =>
        (await session()).cancelCall(taskId.slice(TASK_PREFIX.length), "Stopped from T3 Code."),
      )
    : "no-such-call";
  if (outcome === "no-such-call")
    return yield* lumeProtocolError("lume no longer has this command");
});

/**
 * A lume Session's released tool Calls as T3's `pendingBackgroundTasks`: a released Call holds the
 * thread (`awaited`), a detached one (a service) is listed but holds nothing. Built from the
 * transcript's tool parts, so it is rebuilt from the host's view whenever T3 reads the Session.
 */
export function makeLumeBackground() {
  const entries = new Map<string, OrchestrationV2PendingBackgroundTask>();
  let tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [];
  const publish = () => {
    tasks = [...entries.values()];
    return true;
  };

  return {
    /** The roster T3 shows, in release order. */
    get tasks() {
      return tasks;
    },
    /** Takes a tool part as it stands now; whether the roster changed. */
    update(part: ToolPart): boolean {
      const taskId = `${TASK_PREFIX}${part.id}`;
      const live =
        part.yielded === true && (part.status === "running" || part.status === "waiting");
      if (!live) return entries.delete(taskId) && publish();
      const previous = entries.get(taskId);
      const command = part.tool === "bash" ? lumeShellCommand(part.input).trim() : "";
      const task: OrchestrationV2PendingBackgroundTask = {
        taskId,
        kind: "command",
        description: command === "" ? (part.tool ?? "tool") : command,
        ...(command === "" ? {} : { command }),
        ...(part.detached === true ? {} : { awaited: true as const }),
      };
      if (previous !== undefined && previous.awaited === task.awaited) return false;
      entries.set(taskId, task);
      return publish();
    },
    /** Drops what an idle Session cannot still run: its awaited Calls. A service runs on. */
    idle(): boolean {
      let dropped = false;
      for (const [taskId, task] of entries)
        if (task.awaited === true) dropped = entries.delete(taskId) || dropped;
      return dropped && publish();
    },
    /** Empties the roster, which the next view rebuilds. */
    clear(): boolean {
      if (entries.size === 0) return false;
      entries.clear();
      return publish();
    },
  };
}

export type LumeBackground = ReturnType<typeof makeLumeBackground>;
