import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { OrchestratorV2Shape } from "../src/orchestration-v2/Orchestrator.ts";

const SETTLED = new Set(["completed", "failed", "interrupted", "cancelled"]);

/** Waits on what a thread shows, read again after each event it stores. */
export const threadWaits = (orchestrator: OrchestratorV2Shape, threadId: ThreadId) => {
  const projection = orchestrator.getThreadProjection(threadId);

  /** The first thing `read` finds on the thread, looked for now and after each stored event. */
  const until = <A>(read: (thread: OrchestrationV2ThreadProjection) => A | undefined) =>
    Effect.gen(function* () {
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      const found = yield* Stream.succeed(undefined).pipe(
        Stream.concat(orchestrator.streamStoredEventsFrom({ threadId, afterSequence })),
        Stream.mapEffect(() => projection),
        Stream.map(read),
        Stream.filter((result) => result !== undefined),
        Stream.runHead,
      );
      return Option.getOrThrow(found);
    });

  const settled = (ordinal: number) =>
    until(({ runs }) => runs.find((run) => run.ordinal === ordinal && SETTLED.has(run.status)));

  /** Run `ordinal`, once its provider turn names the provider's own turn. */
  const followed = (ordinal: number) =>
    until(({ runs, providerTurns }) => {
      const run = runs.find((candidate) => candidate.ordinal === ordinal);
      const turn = providerTurns.find(({ runAttemptId }) => runAttemptId === run?.activeAttemptId);
      return turn?.nativeTurnRef == null ? undefined : run;
    });

  return { projection, until, settled, followed };
};
