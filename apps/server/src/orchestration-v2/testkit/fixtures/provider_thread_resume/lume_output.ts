import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  projectionFor,
  PROVIDER_THREAD_RESUME_FIRST_PROMPT,
  PROVIDER_THREAD_RESUME_SECOND_PROMPT,
} from "../shared.ts";

const FIRST_FINAL = "provider thread resume fixture first turn complete";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/**
 * After the idle release, fresh `lume protocol` bridges must launch the first Session as a resume,
 * and the resumed model still sees the first exchange.
 */
export function assertLumeProviderThreadResumeOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const starts = transcript.entries.filter(
    (entry) => entry.type === "expect_outbound" && field(entry.frame, "type") === "process_start",
  );
  assert.lengthOf(starts, 4, "the idle release must retire the first home and session bridges");
  const launches = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" && field(entry.frame, "op") === "app.launch"
      ? [field(field(field(field(entry.frame, "input"), "launch"), "launch"), "session")]
      : [],
  );
  const resumes = launches.filter((session) => session !== undefined);
  assert.isNotEmpty(resumes, "the respawned bridges must resume the first Session");
  for (const session of resumes)
    assert.deepEqual(session, { type: "resume", sessionId: "<client-id:1>", fork: false });

  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [
    PROVIDER_THREAD_RESUME_FIRST_PROMPT,
    PROVIDER_THREAD_RESUME_SECOND_PROMPT,
  ]);
  assert.lengthOf(projection.providerThreads, 1, "resume must keep one provider thread");
  const answers = projection.turnItems.flatMap((item) =>
    item.type === "assistant_message" ? [item.text] : [],
  );
  assert.include(answers.at(-1), FIRST_FINAL, "the resumed session must remember the first answer");
}
