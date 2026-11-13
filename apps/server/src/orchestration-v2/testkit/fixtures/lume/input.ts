import { MESSAGE_STEERING_STEER_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

const LUME_REASONING_PROMPT = "What is 17 times 19? Think briefly, then answer only the number.";
const LUME_TOOL_PROMPT = "Run `printf TOOL_OK` with bash, then reply DONE.";
const LUME_FORM_PROMPT =
  "Use ask to ask one choice question: Tea or coffee? Options Tea and Coffee. Wait for my answer, then reply with that word. If ask is unavailable, reply UNAVAILABLE; do not inspect files or run commands.";

export function lumeReasoningInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: LUME_REASONING_PROMPT }] };
}

export function lumeToolInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: LUME_TOOL_PROMPT }] };
}

const LUME_FORM_DECLINE_PROMPT =
  "Use ask to ask one choice question: Tea or coffee? Options Tea and Coffee. When the answer arrives, reply ANSWERED if I picked one, or DECLINED if I dismissed the question. If ask is unavailable, reply UNAVAILABLE; do not inspect files or run commands.";

// lume's ask returns at once, so the question outlives the turn that asked it; the answer reaches
// the model in the wake turn it starts.
export function lumeFormInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: LUME_FORM_PROMPT },
      { type: "await_run_status", targetRunIndex: 1, status: "completed" },
      { type: "answer_next_user_input_request", answers: { q1: "Tea" } },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}

export function lumeFormDeclineInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: LUME_FORM_DECLINE_PROMPT },
      { type: "await_run_status", targetRunIndex: 1, status: "completed" },
      { type: "approve_next_runtime_request", decision: "decline" },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}

export const LUME_SUBAGENT_CHILD_TASK = "Reply with exactly: CHILD_OK";
const LUME_SUBAGENT_PROMPT = `Call the agent tool once to start one agent with role main and task "${LUME_SUBAGENT_CHILD_TASK}", then end your turn. When its report arrives, reply with exactly the agent's answer.`;

// lume's agent call returns once the child is accepted; its report wakes the parent later.
export function lumeSubagentInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: LUME_SUBAGENT_PROMPT },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}

const LUME_STEER_PROMPT =
  "Run `sleep 3` with bash, then respond with exactly: steering fixture initial response";

// The tool call keeps the turn running, so the steer reaches the model at its next step.
export function lumeSteerInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: LUME_STEER_PROMPT },
      { type: "steer", text: MESSAGE_STEERING_STEER_PROMPT, targetRunIndex: 1 },
    ],
  };
}

export const LUME_SWITCH_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1017";

// Default, then an explicit model, then Default again, which must restore the opening selection.
export function lumeModelSwitchInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: "Respond with exactly: first" },
      { type: "set_model", model: LUME_SWITCH_MODEL },
      { type: "message", text: "Respond with exactly: second" },
      { type: "set_model", model: "default" },
      { type: "message", text: "Respond with exactly: third" },
    ],
  };
}

const LUME_BACKGROUND_PROMPT =
  "Run `sleep 5; printf BG_OK` with bash and end your turn as soon as it moves to the background. When its result arrives, reply with exactly its output.";

// Recorded with a 2 s background deadline: the call outlives its turn, and its report wakes lume.
export function lumeBackgroundInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: LUME_BACKGROUND_PROMPT },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
    ],
  };
}

// Recorded with a 1 ms model stall timeout and no retries, so the turn fails before any answer.
export function lumeFailedTurnInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: "Respond with exactly: never" }] };
}

// Recorded with compaction triggered between the context before and after one compaction: the
// first turn's long answer pushes the second turn over it, and the summary brings it back under.
export function lumeCompactionInput(): OrchestratorFixtureInput {
  return {
    steps: [
      {
        type: "message",
        text: "Without using any tool, write the integers from 1 to 1500 separated by single spaces, and nothing else.",
      },
      { type: "message", text: "Respond with exactly: two" },
    ],
  };
}
