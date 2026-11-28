import type { ToolPart } from "@repo/transcript";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts";

import { lumeShellCommand } from "./projection.ts";

/** A released Call on the roster, with the lume Call id Stop cancels it by. */
interface LumeBackgroundEntry {
  readonly callId: string;
  readonly task: OrchestrationV2PendingBackgroundTask;
}

/**
 * A lume Session's released tool Calls as T3's `pendingBackgroundTasks`: a released Call holds the
 * thread (`awaited`), a detached one (a service) is listed but holds nothing. Built from the
 * transcript's tool parts, so it is rebuilt from the host's view whenever T3 reads the Session.
 */
export function makeLumeBackground() {
  const entries = new Map<string, LumeBackgroundEntry>();
  let tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [];
  const publish = () => {
    tasks = [...entries.values()].map((entry) => entry.task);
    return true;
  };

  return {
    /** The roster T3 shows, in release order. */
    get tasks() {
      return tasks;
    },
    /** The lume Call ids of the roster, which Stop cancels. */
    get calls() {
      return [...entries.values()].map((entry) => entry.callId);
    },
    /** Takes a tool part as it stands now; whether the roster changed. */
    update(part: ToolPart): boolean {
      // The task id is the tool row's native id, so T3 reads the row and the task as one.
      const taskId = `tool:${part.id}`;
      const live =
        part.yielded === true && (part.status === "running" || part.status === "waiting");
      if (!live) return entries.delete(taskId) && publish();
      const previous = entries.get(taskId)?.task;
      const command = part.tool === "bash" ? lumeShellCommand(part.input).trim() : "";
      const task: OrchestrationV2PendingBackgroundTask = {
        taskId,
        kind: "command",
        description: command === "" ? (part.tool ?? "tool") : command,
        ...(command === "" ? {} : { command }),
        ...(part.detached === true ? {} : { awaited: true as const }),
      };
      if (previous !== undefined && previous.awaited === task.awaited) return false;
      entries.set(taskId, { callId: part.id, task });
      return publish();
    },
    /** Drops what an idle Session cannot still run: its awaited Calls. A service runs on. */
    idle(): boolean {
      let dropped = false;
      for (const [taskId, entry] of entries)
        if (entry.task.awaited === true) dropped = entries.delete(taskId) || dropped;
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
