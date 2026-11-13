import { describe, expect, it } from "@effect/vitest";
import type { ObservedItem } from "@repo/protocol";

import {
  lumeFormAnswers,
  lumeFormQuestions,
  lumeToolInput,
  lumeTurnOutcome,
  lumeValueText,
} from "./projection.ts";

const item: ObservedItem = {
  id: "q1",
  title: "Setup",
  opener: { extensionId: "attention" },
  blocking: false,
  openedAt: "2026-01-01T00:00:00.000Z",
  state: "open",
  answers: [],
  blocks: [
    {
      kind: "input",
      header: "Drink",
      prompt: "Tea or coffee?",
      field: { type: "choice", options: [{ label: "Tea" }, { label: "Coffee" }], other: false },
    },
    { kind: "input", header: "Go", prompt: "Proceed?", field: { type: "confirm" } },
    { kind: "input", header: "Notes", prompt: "Notes", optional: true, field: { type: "text" } },
  ],
};

describe("lume form questions", () => {
  it("numbers questions by input and maps each field kind", () => {
    expect(lumeFormQuestions(item)).toMatchObject([
      {
        id: "q1",
        header: "Drink",
        question: "Tea or coffee?",
        options: [{ label: "Tea" }, { label: "Coffee" }],
        allowCustomAnswer: false,
        required: true,
      },
      { id: "q2", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] },
      { id: "q3", question: "Notes", options: [], allowCustomAnswer: true, required: false },
    ]);
  });

  it("keeps lume's input numbering past an input it cannot read", () => {
    const partly: ObservedItem = { ...item, blocks: [{ kind: "input" }, ...item.blocks] };
    expect(lumeFormQuestions(partly).map((question) => question.id)).toEqual(["q2", "q3", "q4"]);
    expect(lumeFormAnswers(partly, { q2: "Tea", q3: "Yes" })).toEqual([
      { input: 2, answer: { selected: [0] } },
      { input: 3, answer: { confirmed: true } },
    ]);
  });

  it("answers inputs by position and leaves unanswered optional inputs out", () => {
    expect(lumeFormAnswers(item, { q1: "Coffee", q2: "No" })).toEqual([
      { input: 1, answer: { selected: [1] } },
      { input: 2, answer: { confirmed: false } },
    ]);
  });

  it("refuses answers an input cannot take instead of guessing", () => {
    expect(lumeFormAnswers(item, { q1: "Water", q2: "Yes" })).toBe(
      "Question 1 takes one of its options.",
    );
    expect(lumeFormAnswers(item, { q1: "Tea", q2: "Maybe" })).toBe("Question 2 takes Yes or No.");
    expect(lumeFormAnswers(item, { q2: "Yes" })).toBe("Question 1 needs an answer.");
  });
});

describe("lume turn outcome", () => {
  it("reads stop causes as T3 terminals, keeping lume's failure reason", () => {
    expect(lumeTurnOutcome({ stopCause: "toolTerminate" })).toEqual({ status: "completed" });
    expect(lumeTurnOutcome({ stopCause: "stopRequested" })).toEqual({ status: "interrupted" });
    expect(lumeTurnOutcome({ stopCause: "overflow" })).toEqual({
      status: "failed",
      message: "The conversation no longer fits the model's context window.",
      failureClass: "provider_error",
    });
    expect(
      lumeTurnOutcome({
        stopCause: "error",
        errorMessage: "402 Payment Required",
        failureKind: "stall",
      }),
    ).toEqual({
      status: "failed",
      message: "402 Payment Required",
      failureClass: "provider_error",
      code: "stall",
    });
  });

  it("reads quota and rate limits as usage limits that lift at the earliest reset", () => {
    expect(
      lumeTurnOutcome({
        stopCause: "error",
        errorMessage: "Every account is out of quota.",
        failureKind: "quota",
        limits: [
          {
            model: "openrouter/a",
            accounts: [
              { account: "work", reason: "quota", resetsAt: Date.UTC(2026, 0, 2, 9) },
              { account: "old", reason: "relogin_required" },
            ],
          },
          {
            model: "openrouter/b",
            accounts: [{ account: "home", reason: "quota", resetsAt: Date.UTC(2026, 0, 2, 8) }],
          },
        ],
      }),
    ).toEqual({
      status: "failed",
      message: "Every account is out of quota.",
      failureClass: "usage_limit",
      code: "quota",
      resetAt: "2026-01-02T08:00:00.000Z",
    });
    expect(lumeTurnOutcome({ stopCause: "error", failureKind: "rate_limit" })).toEqual({
      status: "failed",
      message: "The model request failed.",
      failureClass: "usage_limit",
      code: "rate_limit",
    });
  });
});

describe("lume protocol values", () => {
  it("shows the value a protocol value carries, not its envelope", () => {
    expect(lumeValueText({ type: "json", value: "TOOL_OK" })).toBe("TOOL_OK");
    expect(
      lumeValueText({
        type: "json",
        value: { version: 1, channel: "stdout", index: 0, text: "TOOL_OK", truncated: false },
      }),
    ).toBe("TOOL_OK");
    expect(lumeValueText({ type: "json", value: { type: "text", value: "done" } })).toBe("done");
    expect(lumeValueText({ type: "json", value: { exitCode: 0 } })).toBe('{"exitCode":0}');
    expect(lumeValueText({ type: "truncated", reason: "too large", preview: "abc" })).toBe("abc");
    expect(lumeValueText({ type: "unavailable", reason: "binary" })).toBe("(unavailable: binary)");
    expect(lumeValueText(undefined)).toBeUndefined();
  });

  it("reads a tool's input as the JSON it carries", () => {
    expect(
      lumeToolInput({
        type: "json",
        value: { description: "Print TOOL_OK", command: "printf TOOL_OK" },
      }),
    ).toEqual({ description: "Print TOOL_OK", command: "printf TOOL_OK" });
    expect(lumeToolInput({ type: "truncated", reason: "too large" })).toBeUndefined();
  });
});
