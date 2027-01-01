import type { Failure, Json, Message } from "@repo/data";
import type { CallStatus } from "@repo/session-model";
import {
  humanInput,
  inputTexts,
  type InputPart,
  type RecordedUsage,
  shownInput,
  type ToolPart,
  type TurnView,
} from "@repo/transcript";
import type { MessageId, RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItemStatus } from "@t3tools/contracts/orchestrationV2";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import { compactDigest } from "@t3tools/provider-core/server/IdAllocator";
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
): LumeTurnOutcome | undefined {
  if (turn.state !== "done" && turn.state !== "failed") return undefined;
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

export function lumeTurnTokenUsage(input: {
  readonly usage: RecordedUsage;
  readonly models: readonly string[];
  readonly complete: boolean;
}): TurnTokenUsage {
  const inputTokens = count(input.usage.inputTokens);
  const outputTokens = count(input.usage.outputTokens);
  const cachedInputTokens = count(input.usage.cacheReadTokens);
  const cacheCreationTokens = count(input.usage.cacheWriteTokens);
  const reasoningTokens = count(input.usage.reasoningTokens);
  const common = {
    usageScope: "main_agent" as const,
    hasSubagents: false,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(input.models.length ? { models: input.models } : {}),
  };
  if (input.complete && inputTokens !== undefined && outputTokens !== undefined) {
    return { ...common, usageStatus: "complete", inputTokens, outputTokens };
  }
  return {
    ...common,
    usageStatus:
      inputTokens === undefined && outputTokens === undefined ? "unavailable" : "partial",
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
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

/**
 * The text a tool row shows as its output: what the model received, else why the call failed, else
 * the value it recorded. lume keeps only the head of a long text, which the row says.
 */
export function lumeToolOutput(part: ToolPart): string | undefined {
  if (part.text !== undefined)
    return part.textBytes === undefined
      ? part.text
      : `${part.text}\n\n[Output cut here; it is ${part.textBytes} bytes long.]`;
  if (part.failure !== undefined) return part.failure.message;
  if (part.value === undefined || part.value === null) return undefined;
  return typeof part.value === "string" ? part.value : JSON.stringify(part.value, null, 2);
}

/** The command a shell tool ran, or "" when its input names none. */
export function lumeShellCommand(input: Json | undefined): string {
  const command = Predicate.isObject(input)
    ? (input as Record<string, unknown>)["command"]
    : undefined;
  return typeof command === "string" ? command : "";
}

export const LUME_T3_INPUT = "t3:runtime:v1:";

export const LUME_T3_STEER = "t3:steer:v1:";

/**
 * The key a run attempt's message is sent under. Derived, so a message sent again after a crash
 * is the same one to lume, and a restarted T3 finds the run of an attempt it does not follow.
 * The message is part of it: a T3 restored from a backup gives a new message an old attempt id.
 */
export const lumeSendKey = (attemptId: RunAttemptId, messageId: MessageId) =>
  `${LUME_T3_INPUT}${compactDigest(`${attemptId}\n${messageId}`)}`;

/** A restarted adapter has lost its local sets, but T3 already persisted both inputs. */
export const lumeOwnInput = (key: string) =>
  key.startsWith(LUME_T3_INPUT) || key.startsWith(LUME_T3_STEER);

/** The keys of the tasks a Session's caller gives it: the one that made it, then each later one. */
const CALLER_TASK = /^kernel\/(?:start|own\/\d+)$/u;

/** An input T3 sent with its context beside the prompt; undefined for any other shape. */
export const lumeSentContext = (input: Json) =>
  Predicate.isObject(input) && Predicate.isString((input as Record<string, unknown>)["context"])
    ? (input as unknown as { readonly prompt: Message; readonly context: string })
    : undefined;

type InputRow =
  | { kind: "user" | "task" | "source"; text: string }
  | { kind: "agent"; text: string; senderThreadId: ThreadId };

/** The thread that shows lume Session `sessionId`, if one does. */
export type LumeThreadOf = (sessionId: string) => ThreadId | undefined;

/**
 * What an input shows. One a Session sent that `threadOf` knows is that agent's message; one of
 * any other sender than a person is a notice that names it.
 */
export function lumeInputRows(input: TurnView | InputPart, threadOf?: LumeThreadOf): InputRow[] {
  const rows: InputRow[] = [];
  if (input.kind !== "input") return rows;
  const texts = inputTexts(input.input);
  // Without context beside the prompt, the last text of a T3 send is runtime instructions. The key
  // marks it, so user prose is never matched.
  if (input.key.startsWith(LUME_T3_INPUT) && lumeSentContext(input.input) === undefined)
    texts.pop();
  for (const [index, raw] of texts.entries()) {
    const hint = input.presentation?.[index];
    if (hint?.report || !raw) continue;
    if (hint?.task || (!hint && CALLER_TASK.test(input.key))) {
      rows.push({ kind: "task", text: raw });
      continue;
    }
    const source = hint?.source ?? (!hint && input.from !== "caller" ? input.from : undefined);
    if (source !== undefined) {
      const text = shownInput(raw, hint);
      const senderThreadId = threadOf?.(input.from);
      if (senderThreadId !== undefined) rows.push({ kind: "agent", text, senderThreadId });
      else rows.push({ kind: "source", text: `From ${source}\n${text}` });
      continue;
    }
    const text = humanInput(raw, hint);
    if (!text) continue;
    const last = rows.at(-1);
    if (last?.kind === "user") last.text += text;
    else rows.push({ kind: "user", text });
  }
  return rows;
}

/** A snapshot has no tool rows. A report stays on its Call, never in the conversation. */
export function* lumeConversation(turns: Iterable<TurnView>, threadOf: LumeThreadOf) {
  function* inputRows(input: TurnView | InputPart, id: string, at: string | undefined) {
    for (const [index, row] of lumeInputRows(input, threadOf).entries()) {
      yield {
        id: `input:${id}${index === 0 ? "" : `:${index}`}`,
        role: row.kind === "source" ? ("system" as const) : ("user" as const),
        createdBy: row.kind === "user" ? ("user" as const) : ("agent" as const),
        ...(row.kind === "agent" ? { senderThreadId: row.senderThreadId } : {}),
        text: row.text,
        at,
      };
    }
  }
  for (const turn of turns) {
    yield* inputRows(turn, turn.item, turn.startedAt);
    for (const run of [turn, ...turn.linked]) {
      let reply = "";
      let id = `reply:${run.item}`;
      for (const part of run.parts) {
        if (part.kind === "text") reply += part.text;
        if (part.kind !== "input") continue;
        const rows = [...inputRows(part, part.id, run.startedAt)];
        if (!rows.length) continue;
        if (reply)
          yield {
            id,
            role: "assistant" as const,
            createdBy: "agent" as const,
            text: reply,
            at: run.startedAt,
          };
        yield* rows;
        reply = "";
        id = `reply:${run.item}:${part.id}`;
      }
      if (reply)
        yield {
          id,
          role: "assistant" as const,
          createdBy: "agent" as const,
          text: reply,
          at: run.endedAt,
        };
    }
  }
}
