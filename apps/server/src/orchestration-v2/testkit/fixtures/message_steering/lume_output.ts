import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";
import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { lumeEvents, lumeSendDeliveries } from "../lume/output.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessageInputIntents,
  MESSAGE_STEERING_STEER_PROMPT,
  projectionFor,
} from "../shared.ts";

/**
 * The one-step first turn ends before the steer reaches it, so lume queues the steer for the next
 * turn (the owner's choice), which T3 runs as a continuation; the steer completes there.
 */
export function assertLumeMessageSteeringOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assert.deepEqual(lumeSendDeliveries(transcript), ["queue", "steer"]);
  const events = lumeEvents(transcript);
  assert.isFalse(
    events.some((event) => Reflect.get(Object(event), "type") === "steering_injected"),
  );

  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessageInputIntents(projection, ["turn_start", "steer"]);
  const steer = projection.turnItems.find(
    (item) => item.type === "user_message" && item.text === MESSAGE_STEERING_STEER_PROMPT,
  );
  assert.equal(steer?.status, "completed");
  assertAssistantTextIncludes(projection, "steering fixture observed");
  assert.lengthOf(projection.providerTurns, 2, "the missed steer runs in lume's next turn");
}
