import type { Failure, Json } from "@repo/data";
import type { CallStatus } from "@repo/session-model";
import type { RecordedUsage, ToolPart, TurnView } from "@repo/transcript";
import type { OrchestrationV2TurnItemStatus, TurnTokenUsage } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";

export type LumeTurnOutcome =
  | { readonly status: "completed" | "interrupted" | "cancelled" }
  | {
      readonly status: "failed";
      readonly message: string;
      readonly failureClass: "usage_limit" | "provider_error";
      readonly code?: string;
      readonly resetAt?: string;
    };

const USAGE_LIMIT_KINDS = new Set<Failure["kind"]>(["quota", "rate_limit"]);

/** How an ended turn reads as a T3 terminal; undefined while it has not ended. */
export function lumeTurnOutcome(
  turn: Pick<TurnView, "state" | "failure" | "endedAt">,
  interruptRequested: boolean,
): LumeTurnOutcome | undefined {
  if (turn.state !== "done" && turn.state !== "failed") return undefined;
  if (interruptRequested) return { status: "interrupted" };
  const failure = turn.failure;
  if (turn.state === "done" || failure === undefined) return { status: "completed" };
  if (failure.kind === "aborted") return { status: "interrupted" };
  const usageLimit = USAGE_LIMIT_KINDS.has(failure.kind);
  const resetAt =
    usageLimit && failure.retryAfterMs !== undefined && turn.endedAt !== undefined
      ? DateTime.formatIso(DateTime.makeUnsafe(Date.parse(turn.endedAt) + failure.retryAfterMs))
      : undefined;
  return {
    status: "failed",
    message: failure.message,
    failureClass: usageLimit ? "usage_limit" : "provider_error",
    code: failure.kind,
    ...(resetAt === undefined ? {} : { resetAt }),
  };
}

const count = (value: number | undefined) =>
  value === undefined || !Number.isFinite(value) || value < 0 ? undefined : Math.trunc(value);

/**
 * The turn's usage as lume recorded it. It stays partial: a turn's totals leave out work outside
 * its own steps, such as agents it started and compaction.
 */
export function lumeTurnTokenUsage(input: {
  readonly usage: RecordedUsage;
  readonly model: string | undefined;
}): TurnTokenUsage {
  const inputTokens = count(input.usage.inputTokens);
  const outputTokens = count(input.usage.outputTokens);
  const cachedInputTokens = count(input.usage.cacheReadTokens);
  const cacheCreationTokens = count(input.usage.cacheWriteTokens);
  const reasoningTokens = count(input.usage.reasoningTokens);
  return {
    usageScope: "main_agent",
    usageStatus:
      inputTokens === undefined && outputTokens === undefined ? "unavailable" : "partial",
    hasSubagents: false,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(input.model === undefined ? {} : { models: [input.model] }),
  };
}

const TOOL_STATUS = {
  running: "running",
  waiting: "running",
  done: "completed",
  failed: "failed",
  cancelled: "interrupted",
  unknown: "failed",
} as const satisfies Record<CallStatus, OrchestrationV2TurnItemStatus>;

/** A tool Call's status as its T3 row shows it. */
export const lumeToolStatus = (status: CallStatus): OrchestrationV2TurnItemStatus =>
  TOOL_STATUS[status];

/** The text a tool row shows as its output: what the model received, or why the call failed. */
export function lumeToolOutput(part: ToolPart): string | undefined {
  return part.text ?? part.failure?.message;
}

/** The command a shell tool ran, or "" when its input names none. */
export function lumeShellCommand(input: Json | undefined): string {
  const command = Predicate.isObject(input)
    ? (input as Record<string, unknown>)["command"]
    : undefined;
  return typeof command === "string" ? command : "";
}

/** The part T3 appends to each turn's message for the model; it is not the user's text. */
const LUME_RUNTIME_INFO_PREFIX = "<runtime_info>";

/**
 * The text a user input shows: an agent prompt, a message's text parts, or plain text, without
 * the runtime instructions T3 adds for the model.
 */
export function lumeInputText(input: Json): string {
  if (typeof input === "string") return input;
  if (!Predicate.isObject(input) || Array.isArray(input)) return "";
  const record = input as Record<string, Json>;
  if ("prompt" in record && record["prompt"] !== undefined) return lumeInputText(record["prompt"]);
  const content = record["content"];
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      if (!Predicate.isObject(part)) return [];
      const text = (part as Record<string, unknown>)["text"];
      return (part as Record<string, unknown>)["type"] === "text" &&
        typeof text === "string" &&
        !text.startsWith(LUME_RUNTIME_INFO_PREFIX)
        ? [text]
        : [];
    })
    .join("");
}
