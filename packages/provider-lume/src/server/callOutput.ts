import { type AgentSession, RUNNING_OUTPUT_BYTES, type RunningOutput } from "@repo/session-model";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { lumeCall } from "./errors.ts";
import type { LumeItemContext } from "./turn.ts";

/**
 * After a replacement larger than `LARGE_REPLACEMENT_CHARS`, a Call is not read again for this
 * long: T3's own limits for a viewer that fell behind, which explicit replacements bypass.
 */
const REPLACE_INTERVAL = "500 millis";
const LARGE_REPLACEMENT_CHARS = 16 * 1024;

type CallReader = Pick<AgentSession, "calls">;

interface FollowedCall {
  readonly sessionId: string;
  readonly callId: string;
  readonly item: Pick<OrchestrationV2TurnItem, "id" | "threadId">;
  /** The output as last read, which T3 has; absent until the first read. */
  shown: RunningOutput | undefined;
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
 * read, one read per Call at a time. What it adds is appended while lume gives the whole output and
 * it still starts with what T3 has, which a secret masked since then changes; else it is replaced.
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
    const { shown } = call;
    if (output.bytes === shown?.bytes) return;
    call.shown = output;
    const appends =
      shown !== undefined &&
      output.bytes <= RUNNING_OUTPUT_BYTES &&
      output.text.startsWith(shown.text);
    yield* context.emit({
      type: "command_output.delta",
      driver: context.driver,
      threadId: call.item.threadId,
      itemId: call.item.id,
      ...(appends
        ? { chunk: output.text.slice(shown.text.length), snapshot: () => output.text }
        : { chunk: output.text, replace: true }),
    });
    if (!appends && output.text.length > LARGE_REPLACEMENT_CHARS)
      yield* Effect.sleep(REPLACE_INTERVAL);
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
        shown: undefined,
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
