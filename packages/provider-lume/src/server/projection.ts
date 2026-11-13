import {
  isKnownItemBlock,
  isKnownItemField,
  type ModelLimits,
  type ObservedItem,
  type ProtocolUsage,
  type ProtocolValue,
  type SessionEntry,
} from "@repo/protocol";
import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
  TurnTokenUsage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";

type ItemAnswer =
  | { readonly selected: ReadonlyArray<number> }
  | { readonly other: string }
  | { readonly text: string }
  | { readonly confirmed: boolean };

const CONFIRM_OPTIONS = [
  { label: "Yes", description: "Yes" },
  { label: "No", description: "No" },
];

/** The JSON a lume protocol value carries; a lost or cut value carries none. */
export function lumeToolInput(value: ProtocolValue | undefined): unknown {
  return value?.type === "json" ? value.value : undefined;
}

/** Shown text of a tool's partial output or result, or the notice for a lost or cut value. */
export function lumeValueText(value: ProtocolValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.type === "unavailable") return `(unavailable: ${value.reason})`;
  if (value.type === "truncated") return value.preview ?? `(truncated: ${value.reason})`;
  return jsonText(value.value);
}

function jsonText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.flatMap((part) => {
      const text = jsonText(part);
      return text === undefined ? [] : [text];
    });
    return parts.length === 0 ? undefined : parts.join("");
  }
  if (Predicate.isObject(value)) {
    // A live output chunk, or a text part of a result.
    if (typeof value["text"] === "string") return value["text"];
    if (value["type"] === "text" && typeof value["value"] === "string") return value["value"];
    if ("content" in value) return jsonText(value["content"]);
  }
  return JSON.stringify(value);
}

export type LumeTurnOutcome =
  | { readonly status: "completed" | "interrupted" | "cancelled" }
  | {
      readonly status: "failed";
      readonly message: string;
      readonly failureClass: "usage_limit" | "provider_error";
      readonly code?: string;
      readonly resetAt?: string;
    };

const STOP_FAILURES: Partial<Record<string, string>> = {
  error: "The model request failed.",
  overflow: "The conversation no longer fits the model's context window.",
  maxSteps: "lume stopped the turn at its step limit.",
  budgetExceeded: "lume stopped the turn at its cost budget.",
  unknownCost: "lume stopped the turn because its cost could not be measured.",
  answerExhausted: "lume stopped the turn after its answer attempts ran out.",
};

const USAGE_LIMIT_KINDS = new Set(["quota", "rate_limit"]);

/** When the first unusable account lifts its quota, if lume knows. */
function earliestReset(limits: ReadonlyArray<ModelLimits> | undefined): string | undefined {
  const resets = (limits ?? []).flatMap((limit) =>
    limit.accounts.flatMap((account) =>
      account.reason === "quota" && account.resetsAt !== undefined ? [account.resetsAt] : [],
    ),
  );
  return resets.length === 0
    ? undefined
    : DateTime.formatIso(DateTime.makeUnsafe(Math.min(...resets)));
}

/** How lume's `turn_end` stop cause reads as a T3 turn terminal. */
export function lumeTurnOutcome(input: {
  readonly stopCause: string;
  readonly errorMessage?: string | undefined;
  readonly failureDetail?: string | undefined;
  readonly failureKind?: string | undefined;
  readonly limits?: ReadonlyArray<ModelLimits> | undefined;
}): LumeTurnOutcome {
  switch (input.stopCause) {
    case "completed":
    case "toolTerminate":
      return { status: "completed" };
    case "aborted":
    case "stopRequested":
      return { status: "interrupted" };
    case "branched":
      return { status: "cancelled" };
  }
  const usageLimit = input.failureKind !== undefined && USAGE_LIMIT_KINDS.has(input.failureKind);
  const resetAt = usageLimit ? earliestReset(input.limits) : undefined;
  return {
    status: "failed",
    message:
      input.failureDetail ??
      input.errorMessage ??
      STOP_FAILURES[input.stopCause] ??
      `lume ended the turn (${input.stopCause}).`,
    failureClass: usageLimit ? "usage_limit" : "provider_error",
    ...(input.failureKind === undefined ? {} : { code: input.failureKind }),
    ...(resetAt === undefined ? {} : { resetAt }),
  };
}

const count = (value: number | null) =>
  value === null || !Number.isFinite(value) || value < 0 ? undefined : Math.trunc(value);

/**
 * The turn's usage as lume reported it. It stays partial: lume's turn totals leave out work
 * outside the turn's own steps, such as executor children and compaction.
 */
export function lumeTurnTokenUsage(input: {
  readonly usage: ProtocolUsage;
  readonly hasSubagents: boolean;
  readonly model: string | undefined;
}): TurnTokenUsage {
  const inputTokens = count(input.usage.input);
  const outputTokens = count(input.usage.output);
  const cachedInputTokens = count(input.usage.cacheRead);
  const cacheCreationTokens = count(input.usage.cacheWrite);
  const reasoningTokens = count(input.usage.reasoning);
  return {
    usageScope: "main_agent",
    usageStatus:
      inputTokens === undefined && outputTokens === undefined ? "unavailable" : "partial",
    hasSubagents: input.hasSubagents,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(input.model === undefined ? {} : { models: [input.model] }),
  };
}

/** Tokens a step's request and reply hold, the nearest typed fact lume gives for context use. */
export function lumeStepContextTokens(usage: ProtocolUsage): number | undefined {
  const inputTokens = count(usage.input);
  if (inputTokens === undefined) return undefined;
  return inputTokens + (count(usage.output) ?? 0);
}

const nonBlank = (value: string | undefined, fallback: string) =>
  value !== undefined && value.trim() !== "" ? value.trim() : fallback;

/** One question per input block, numbered as lume numbers inputs: `q<N>` for input N. */
export function lumeFormQuestions(
  item: ObservedItem,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const questions: Array<OrchestrationV2UserInputQuestion> = [];
  let position = 0;
  for (const block of item.blocks) {
    // lume numbers every input block, including one whose shape this version cannot read.
    if (block.kind === "input") position += 1;
    if (!isKnownItemBlock(block) || block.kind !== "input") continue;
    const id = `q${position}`;
    const header = nonBlank(block.header, nonBlank(item.title, "Question"));
    const question = nonBlank(block.prompt, header);
    const required = block.optional !== true;
    const field = block.field;
    if (!isKnownItemField(field) || field.type === "text") {
      questions.push({ id, header, question, options: [], allowCustomAnswer: true, required });
    } else if (field.type === "confirm") {
      questions.push({ id, header, question, options: CONFIRM_OPTIONS, required });
    } else {
      questions.push({
        id,
        header,
        question,
        options: field.options.map((option) => ({
          label: nonBlank(option.label, "Option"),
          description: nonBlank(option.description, nonBlank(option.label, "Option")),
        })),
        multiSelect: field.multiple === true,
        allowCustomAnswer: field.other === true,
        required,
      });
    }
  }
  return questions;
}

const answerValues = (value: unknown): ReadonlyArray<string> | undefined => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  return undefined;
};

/**
 * T3's answers keyed by question id as lume's answers by input position. Unanswered optional
 * inputs are left out; an answer the input cannot take is an error to show.
 */
export function lumeFormAnswers(
  item: ObservedItem,
  answers: ProviderUserInputAnswers,
): ReadonlyArray<{ readonly input: number; readonly answer: ItemAnswer }> | string {
  const result: Array<{ readonly input: number; readonly answer: ItemAnswer }> = [];
  let position = 0;
  for (const block of item.blocks) {
    if (block.kind === "input") position += 1;
    if (!isKnownItemBlock(block) || block.kind !== "input") continue;
    const values = answerValues(answers[`q${position}`])?.filter((value) => value.trim() !== "");
    if (values === undefined || values.length === 0) {
      if (block.optional === true) continue;
      return `Question ${position} needs an answer.`;
    }
    const field = block.field;
    if (!isKnownItemField(field)) return `Question ${position} has a kind T3 Code cannot answer.`;
    if (field.type === "text") {
      result.push({ input: position, answer: { text: values.join("\n") } });
    } else if (field.type === "confirm") {
      const confirmed = values[0] === "Yes" ? true : values[0] === "No" ? false : undefined;
      if (confirmed === undefined) return `Question ${position} takes Yes or No.`;
      result.push({ input: position, answer: { confirmed } });
    } else {
      const selected = values.map((value) =>
        field.options.findIndex((option) => option.label.trim() === value.trim()),
      );
      if (
        selected.every((index) => index >= 0) &&
        (field.multiple === true || values.length === 1)
      ) {
        result.push({ input: position, answer: { selected } });
      } else if (field.other === true) {
        result.push({ input: position, answer: { other: values.join("\n") } });
      } else {
        return `Question ${position} takes one of its options.`;
      }
    }
  }
  return result;
}

/** The visible text of a durable user or assistant entry, or undefined for other entries. */
export function lumeEntryMessage(
  entry: SessionEntry,
): { readonly role: "user" | "assistant"; readonly text: string } | undefined {
  if (entry.kind === "message") {
    if (entry.message.role !== "user" || entry.display === false) return undefined;
    const text = messageText(entry.message.content);
    return text === "" ? undefined : { role: "user", text };
  }
  if (entry.kind === "reply") {
    const text = entry.responseMessages
      .filter((message) => message.role === "assistant")
      .map((message) => messageText(message.content))
      .join("");
    return text === "" ? undefined : { role: "assistant", text };
  }
  return undefined;
}

/** The part T3 appends to each turn's message for the model; it is not the user's text. */
const LUME_RUNTIME_INFO_PREFIX = "<runtime_info>";

function messageText(
  content: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>,
): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((part) =>
      part.type === "text" &&
      typeof part.text === "string" &&
      !part.text.startsWith(LUME_RUNTIME_INFO_PREFIX)
        ? [part.text]
        : [],
    )
    .join("");
}
