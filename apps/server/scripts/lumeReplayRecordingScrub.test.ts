import { assert, describe, it } from "@effect/vitest";

import { scrubLumeRuntimeInstructions } from "./lumeReplayRecordingScrub.ts";

const INSTRUCTIONS =
  "<runtime_info>In T3 Code.</runtime_info>\n\n<pull_request_linking>Link it.</pull_request_linking>";

describe("scrubLumeRuntimeInstructions", () => {
  it("removes the instructions lume echoes after the message text", () => {
    assert.equal(
      scrubLumeRuntimeInstructions(`Hello\n${INSTRUCTIONS}`),
      "Hello\n<runtime_info></runtime_info>",
    );
    assert.equal(
      scrubLumeRuntimeInstructions(`Hello\n${INSTRUCTIONS.slice(0, 30)}`),
      "Hello\n<runtime_info></runtime_info>",
    );
  });

  it("removes them escaped inside a compaction request, keeping what follows the message", () => {
    const escaped = INSTRUCTIONS.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    assert.equal(
      scrubLumeRuntimeInstructions(`<message>Hello\n\n${escaped}\n</message>\nSummarize.`),
      "<message>Hello\n\n<runtime_info></runtime_info>\n</message>\nSummarize.",
    );
  });
});
