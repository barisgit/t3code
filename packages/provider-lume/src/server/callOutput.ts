import type { AgentSession } from "@repo/session-model";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { lumeCall } from "./errors.ts";
import type { LumeItemContext } from "./turn.ts";

type CallReader = Pick<AgentSession, "calls">;

interface FollowedCall {
  readonly sessionId: string;
  readonly callId: string;
  readonly item: Pick<OrchestrationV2TurnItem, "id" | "threadId">;
  /** The size of the output T3 has; absent until the first read. */
  sent: number | undefined;
  reading: boolean;
  /** Whether the output may have grown since the read in flight began. */
  again: boolean;
}

interface LumeCallOutputContext extends Pick<LumeItemContext, "driver" | "emit"> {
  /** Holds the reads. */
  readonly scope: Scope.Scope;
  /** Runs `read` on lume Session `sessionId`. */
  readonly withSession: <A>(
    sessionId: string,
    read: (session: CallReader) => Promise<A>,
  ) => Promise<A>;
}

/**
 * Shows what running commands write. lume only tells that a Call's output grew, so its tail is
 * read, one read per Call at a time, and only what T3 does not have yet is sent on.
 */
export function makeLumeCallOutput(context: LumeCallOutputContext) {
  const followed = new Map<OrchestrationV2TurnItem["id"], FollowedCall>();

  const readOnce = Effect.fnUntraced(function* (call: FollowedCall) {
    // The next growth or connection reads again after a failure.
    const records = yield* lumeCall("session.calls", () =>
      context.withSession(call.sessionId, (session) => session.calls({ id: call.callId })),
    ).pipe(Effect.orElseSucceed(() => []));
    const output = records[0]?.output;
    // The command's row can have settled during the read, and has the final output then.
    if (output === undefined || followed.get(call.item.id) !== call) return;
    const tail = Buffer.from(output.text, "utf8");
    const grown = output.bytes - (call.sent ?? 0);
    if (grown <= 0) return;
    const replace = call.sent === undefined || grown > tail.length;
    let start = replace ? 0 : tail.length - grown;
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
    call.sent = output.bytes;
    yield* context.emit({
      type: "command_output.delta",
      driver: context.driver,
      threadId: call.item.threadId,
      itemId: call.item.id,
      chunk: tail.subarray(start).toString("utf8"),
      ...(replace ? { replace } : {}),
    });
  });

  const read = Effect.fnUntraced(function* (call: FollowedCall) {
    call.again = true;
    if (call.reading) return;
    call.reading = true;
    yield* Effect.gen(function* () {
      while (call.again && followed.get(call.item.id) === call) {
        call.again = false;
        yield* readOnce(call);
      }
      call.reading = false;
    }).pipe(Effect.forkIn(context.scope));
  });

  return {
    /** Publishes `item`, the row of a Call, and follows the Call while it is a running command. */
    show: Effect.fnUntraced(function* (
      sessionId: string,
      callId: string,
      item: OrchestrationV2TurnItem,
    ) {
      const running = item.type === "command_execution" && item.status === "running";
      // Nothing live may follow the settled row, which has the final output.
      if (!running) followed.delete(item.id);
      yield* context.emit({ type: "turn_item.updated", driver: context.driver, turnItem: item });
      if (!running) return;
      const call = followed.get(item.id) ?? {
        sessionId,
        callId,
        item: { id: item.id, threadId: item.threadId },
        sent: undefined,
        reading: false,
        again: false,
      };
      followed.set(item.id, call);
      yield* read(call);
    }),
    /** Reads the output of the Call `itemId` shows, which grew. */
    grew: (itemId: OrchestrationV2TurnItem["id"]) => {
      const call = followed.get(itemId);
      return call === undefined ? Effect.void : read(call);
    },
    /** Reads every followed Call: what grew while the connection was down was not told. */
    refresh: () => Effect.forEach([...followed.values()], read, { discard: true }),
    clear: () => followed.clear(),
  };
}

export type LumeCallOutput = ReturnType<typeof makeLumeCallOutput>;
