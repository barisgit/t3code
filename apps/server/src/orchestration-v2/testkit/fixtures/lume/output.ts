import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";
import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertProviderNativeSubagentRootTurns,
  assertSemanticProjectionIntegrity,
  assertUserMessageInputIntents,
  assertUserMessagesInclude,
  MESSAGE_STEERING_STEER_PROMPT,
  projectionFor,
} from "../shared.ts";
import { LUME_SUBAGENT_CHILD_TASK, LUME_SWITCH_MODEL } from "./input.ts";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** The session events lume sent, in order. */
export function lumeEvents(transcript: ProviderReplayTranscript): ReadonlyArray<unknown> {
  return transcript.entries.flatMap((entry) =>
    entry.type === "emit_inbound" && field(entry.frame, "t") === "ev"
      ? [field(field(entry.frame, "envelope"), "event")]
      : [],
  );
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
  const events = lumeEvents(transcript);
  const stepUsage = field(
    events.findLast((event) => field(event, "type") === "step_end"),
    "usage",
  );
  const turnUsage = field(
    events.findLast((event) => field(event, "type") === "turn_end"),
    "usage",
  );
  // lume has no typed context-use fact; the last step's tokens stand in, against the catalog window.
  const contextUsage = projection.providerThreads[0]?.contextUsage;
  assert.equal(
    contextUsage?.usedTokens,
    Number(field(stepUsage, "input")) + Number(field(stepUsage, "output")),
  );
  assert.equal(contextUsage?.maxTokens, 1_048_576);
  const turnTokenUsage = projection.providerTurns[0]?.turnTokenUsage;
  assert.equal(turnTokenUsage?.usageStatus, "partial");
  assert.equal(turnTokenUsage?.inputTokens, field(turnUsage, "input"));
  assert.equal(turnTokenUsage?.outputTokens, field(turnUsage, "output"));
}

export function assertLumeToolOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertAssistantTextIncludes(projection, "DONE");
  // The picker's thinking level goes to lume alone; Default keeps the Session's preset and role.
  const choices = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" && field(entry.frame, "op") === "session.choose"
      ? [field(field(entry.frame, "input"), "choice")]
      : [],
  );
  assert.deepEqual(choices, [{ kind: "thinking", level: "low" }]);
  const tool = projection.turnItems.find(
    (item) => item.type === "command_execution" || item.type === "dynamic_tool",
  );
  assert.equal(tool?.type, "command_execution");
  assert.equal(tool?.status, "completed");
  // The row shows lume's decoded values, not their protocol envelopes.
  assert.equal(tool?.type === "command_execution" ? tool.input : null, "printf TOOL_OK");
  assert.equal(tool?.type === "command_execution" ? tool.output : null, "TOOL_OK");
  // lume's tool_update partial reaches the row while the call still runs.
  const partial = result.domainEvents.some(
    (event) =>
      event.type === "turn-item.updated" &&
      event.payload.id === tool?.id &&
      event.payload.status === "running" &&
      event.payload.type === "command_execution" &&
      (event.payload.output ?? "").includes("TOOL_OK"),
  );
  assert.isTrue(partial, "the running tool row must carry lume's partial output");
}

function assertLumeFormRuns(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assert.lengthOf(projection.runtimeRequests, 1);
  const request = projection.runtimeRequests[0];
  assert.equal(request?.kind, "user_input");
  return { projection, request };
}

function lastAnswerText(projection: ReturnType<typeof projectionFor>) {
  return projection.turnItems.findLast((item) => item.type === "assistant_message")?.text;
}

export function assertLumeFormOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const { projection, request } = assertLumeFormRuns(result, transcript);
  assert.equal(request?.status, "resolved");
  assert.deepEqual(request?.answers, { q1: "Tea" });
  assert.include(lastAnswerText(projection) ?? "", "Tea");
}

export function assertLumeFormDeclineOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const { projection, request } = assertLumeFormRuns(result, transcript);
  assert.equal(request?.status, "resolved");
  assert.equal(request?.decision, "decline");
  assert.isTrue(
    transcript.entries.some(
      (entry) => entry.type === "expect_outbound" && field(entry.frame, "op") === "items.dismiss",
    ),
    "a declined question must be dismissed in lume",
  );
  assert.include(lastAnswerText(projection) ?? "", "DECLINED");
}

export function assertLumeSubagentOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  // The child's report wakes the parent, which T3 runs as its own continuation run.
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertProviderNativeSubagentRootTurns(result);
  assert.include(lastAnswerText(projection) ?? "", "CHILD_OK");

  assert.lengthOf(projection.subagents, 1);
  const subagent = projection.subagents[0]!;
  assert.deepInclude(subagent, {
    origin: "provider_native",
    status: "completed",
    runId: projection.runs[0]!.id,
  });
  const child = result.projections.get(subagent.childThreadId!);
  assert.isDefined(child);
  assert.equal(child.thread.lineage.relationshipToParent, "subagent");
  assertUserMessagesInclude(child, [LUME_SUBAGENT_CHILD_TASK]);
  assertAssistantTextIncludes(child, "CHILD_OK");
  assert.isFalse(
    projection.turnItems.some(
      (item) =>
        item.type === "assistant_message" &&
        item.text.trim() === "CHILD_OK" &&
        item.runId === projection.runs[0]!.id,
    ),
    "the child's answer must not land on the parent's first run",
  );
}

/** What T3 sent lume as `session.send` deliveries, in order. */
export function lumeSendDeliveries(transcript: ProviderReplayTranscript): ReadonlyArray<unknown> {
  return transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" && field(entry.frame, "op") === "session.send"
      ? [field(field(entry.frame, "input"), "delivery")]
      : [],
  );
}

export function assertLumeSteerOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assert.deepEqual(lumeSendDeliveries(transcript), ["queue", "steer"]);
  assert.isTrue(
    lumeEvents(transcript).some((event) => field(event, "type") === "steering_injected"),
    "lume must inject the steer into the running turn",
  );
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessageInputIntents(projection, ["turn_start", "steer"]);
  const steer = projection.turnItems.find(
    (item) => item.type === "user_message" && item.text === MESSAGE_STEERING_STEER_PROMPT,
  );
  assert.equal(steer?.status, "completed");
  assertAssistantTextIncludes(projection, "steering fixture observed");
  assert.lengthOf(projection.providerTurns, 1, "an injected steer must not start a lume turn");
}

export function assertLumeModelSwitchOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 3,
    runStatuses: ["completed", "completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  // The picked model switches in place; Default restores the pair and thinking lume opened with.
  const outbound = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [field(entry.frame, "op")] : [],
  );
  const choices = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" && field(entry.frame, "op") === "session.choose"
      ? [field(field(entry.frame, "input"), "choice")]
      : [],
  );
  assert.deepEqual(choices, [
    { kind: "model", model: LUME_SWITCH_MODEL },
    { kind: "role", preset: "default", role: "main" },
    { kind: "thinking", level: "high" },
  ]);
  assert.lengthOf(
    outbound.filter((op) => op === "app.ensureSession"),
    1,
    "switching must stay in the same lume Session",
  );
}

export function assertLumeBackgroundOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const types = lumeEvents(transcript).map((event) => field(event, "type"));
  const firstTurnEnd = types.indexOf("turn_end");
  assert.isAbove(types.indexOf("call_background"), -1, "the call must move to the background");
  assert.isAbove(
    types.indexOf("call_end"),
    firstTurnEnd,
    "the background call must outlive the turn that started it",
  );
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assert.include(lastAnswerText(projection) ?? "", "BG_OK");
  const bash = projection.turnItems.filter(
    (item) => item.type === "command_execution" || item.type === "dynamic_tool",
  );
  assert.isNotEmpty(bash);
  assert.isTrue(
    bash.every((item) => item.status === "completed"),
    "the background call settles when it ends",
  );
  // While the first run ends, the call it sent to the background still runs.
  const firstRunId = projection.runs[0]?.id;
  const firstRunEnd = result.domainEvents.findIndex(
    (event) =>
      event.type === "run.updated" &&
      event.payload.id === firstRunId &&
      event.payload.status !== "starting" &&
      event.payload.status !== "running",
  );
  assert.isAtLeast(firstRunEnd, 0);
  const rowAtRunEnd = result.domainEvents
    .slice(0, firstRunEnd)
    .findLast((event) => event.type === "turn-item.updated" && event.payload.id === bash[0]?.id);
  assert.equal(
    rowAtRunEnd?.type === "turn-item.updated" ? rowAtRunEnd.payload.status : undefined,
    "running",
    "the background call must not settle when its turn does",
  );
}

export function assertLumeFailedTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const turnEnd = lumeEvents(transcript).find((event) => field(event, "type") === "turn_end");
  assert.equal(field(turnEnd, "stopCause"), "error");
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["failed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  const failure = projection.turnItems.find((item) => item.type === "error");
  assert.equal(failure?.type === "error" ? failure.failure.class : null, "provider_error");
  assert.equal(projection.providerThreads[0]?.status, "idle", "a failed turn keeps the thread");
}

export function assertLumeCompactionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertAssistantTextIncludes(projection, "two");
  const compactions = projection.turnItems.filter((item) => item.type === "compaction");
  assert.lengthOf(compactions, 1);
  const compaction = compactions[0];
  assert.equal(compaction?.status, "completed");
  assert.equal(compaction?.runId, projection.runs[1]?.id, "the second turn compacts the first");
  assert.isNotEmpty(compaction?.type === "compaction" ? (compaction.summary ?? "") : "");
}
