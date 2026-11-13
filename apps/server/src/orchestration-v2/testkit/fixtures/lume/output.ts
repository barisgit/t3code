import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";
import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

export function assertLumeReasoningOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertAssistantTextIncludes(projection, "323");
  assert.isTrue(
    projection.turnItems.some((item) => item.type === "reasoning"),
    "reasoning must reach T3's turn items",
  );
  const usage = transcript.entries
    .map((entry) =>
      entry.type === "emit_inbound" ? field(field(entry.frame, "params"), "update") : undefined,
    )
    .findLast((update) => field(update, "sessionUpdate") === "usage_update");
  assert.isDefined(usage);
  const contextUsage = projection.providerThreads[0]?.contextUsage;
  assert.equal(contextUsage?.usedTokens, field(usage, "used"));
  assert.equal(contextUsage?.maxTokens, field(usage, "size"));
  assert.equal(contextUsage?.cost?.amount, field(field(usage, "cost"), "amount"));
  assert.equal(contextUsage?.cost?.currency, field(field(usage, "cost"), "currency"));
  assert.equal(projection.providerTurns[0]?.turnTokenUsage?.usageStatus, "unavailable");
}

export function assertLumeToolOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertAssistantTextIncludes(projection, "DONE");
  const tool = projection.turnItems.find(
    (item) => item.type === "command_execution" || item.type === "dynamic_tool",
  );
  assert.isDefined(tool);
  assert.equal(tool?.status, "completed");
  assert.include(
    tool?.type === "command_execution" || tool?.type === "dynamic_tool" ? tool.output : "",
    "TOOL_OK",
  );
}

export function assertLumeFormOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  const answer = projection.turnItems.findLast((item) => item.type === "assistant_message");
  assert.equal(answer?.text, "Tea");
  assert.lengthOf(projection.runtimeRequests, 1);
  const request = projection.runtimeRequests[0];
  assert.equal(request?.kind, "user_input");
  assert.equal(request?.status, "resolved");
  assert.deepEqual(request?.answers, { q1: "Tea" });
}
