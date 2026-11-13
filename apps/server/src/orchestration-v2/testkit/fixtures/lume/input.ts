import type { OrchestratorFixtureInput } from "../shared.ts";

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

export function lumeFormInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: LUME_FORM_PROMPT },
      { type: "answer_next_user_input_request", answers: { q1: "Tea" } },
    ],
  };
}
