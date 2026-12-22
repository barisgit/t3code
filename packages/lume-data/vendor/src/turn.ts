import { type Failure, failureJsonSchema } from "./failure";
import type { JsonObject } from "./json";
import type { Message } from "./message";
import { dataSchema, type Schema } from "./schema";
import {
	type Cost,
	costJsonSchema,
	type Step,
	type StepMeta,
	type Timing,
	type ToolCall,
	timingJsonSchema,
	type Usage,
	usageJsonSchema,
} from "./step";
import type { ToolResultData } from "./tool-result";

/**
 * At least what a step reports: usage and cost summed over every attempt (retried and fallen-back
 * attempts included), the turn's timing, who served it. `steps` holds the answering attempt of
 * each step; `attempts` holds the ones before it.
 */
export type TurnMeta = {
	readonly models: readonly string[];
	readonly accounts: readonly string[];
	readonly thinking: readonly string[];
	readonly usage: Usage;
	readonly cost: Cost;
	readonly timing: Timing;
	readonly steps: readonly StepMeta[];
	readonly attempts: readonly StepMeta[];
};

type TurnBase<Unjoined extends readonly Message[]> = {
	readonly text: string;
	/** Every message the turn added, steered ones included, in order. Append verbatim. */
	readonly messages: readonly Message[];
	/**
	 * The accepted steers no boundary joined, as their messages in acceptance order. They stay the
	 * caller's: the agent Session sends them as its next run's input.
	 */
	readonly unjoined: Unjoined;
	readonly steps: readonly Step<unknown>[];
	readonly meta: TurnMeta;
};

/** One turn as data. A client reads this without the loop. */
export type Turn<O = undefined> =
	| (TurnBase<readonly []> & {
			readonly stop: "end";
			readonly output: O;
			readonly failure?: undefined;
	  })
	/** A stop condition ended it before an answer: no validated `output`. */
	| (TurnBase<readonly Message[]> & {
			readonly stop: "stopped";
			readonly output?: undefined;
			readonly failure?: undefined;
	  })
	/** `limit`: a continuation rule's bound was spent, such as the output limit cutting replies. */
	| (TurnBase<readonly Message[]> & {
			readonly stop: "failed" | "aborted" | "limit";
			readonly output?: undefined;
			readonly failure: Failure;
	  });

/**
 * The wall time a model stream thought: from its first reasoning delta to its next text or tool
 * call, or its end. Consecutive reasoning parts share one span. ISO instants.
 */
export type ReasoningSpan = { readonly startedAt: string; readonly endedAt: string };

/**
 * What a running turn reports. `text` is a batch of the live partial: the stream's owner
 * coalesces deltas, so a reader that awaits a write per event never awaits one per delta. A
 * batch names the model stream it came from: `attempt` counts the step's invocations from 0
 * across retries and fallbacks, as a model call wrap's context does, and `stream` the model
 * service streams within that attempt from 0, since a call wrap may call `next` more than once.
 */
export type LoopEvent =
	| {
			readonly type: "text";
			readonly step: number;
			readonly attempt: number;
			readonly stream: number;
			readonly text: string;
	  }
	/**
	 * A batch of a model stream's reasoning, named as `text` names its stream. A stream thinks in
	 * spans, `span` counting them from 0: one starts at a reasoning delta while none is open,
	 * `startedAt` when that delta arrived, with `afterText` when the stream had sent text by then,
	 * and ends at the stream's next text or tool call, or its end. Every batch of a span names its
	 * start; the batch that ends it carries `endedAt`, after the span's last text or with it. Live
	 * only: the Step's `responseMessages` hold the reasoning, and its spans are the call wrap's
	 * `reasoningSpansOf`.
	 */
	| {
			readonly type: "reasoning";
			readonly step: number;
			readonly attempt: number;
			readonly stream: number;
			readonly span: number;
			readonly text: string;
			readonly startedAt: string;
			readonly afterText?: true;
			readonly endedAt?: string;
	  }
	| { readonly type: "step"; readonly step: number; readonly result: Step<unknown> }
	| { readonly type: "tool-start"; readonly step: number; readonly call: ToolCall }
	| {
			readonly type: "tool-end";
			readonly step: number;
			readonly call: ToolCall;
			readonly result: ToolResultData;
	  }
	| { readonly type: "round"; readonly step: number; readonly messages: readonly Message[] }
	/** The join point after a step's round and continuation note, if any, before the next call or normal completion. */
	| { readonly type: "boundary"; readonly step: number }
	| { readonly type: "steered"; readonly step: number; readonly messages: readonly Message[] }
	/** The loop's own note that continues the turn (a reply the output limit cut), recorded by a Session. */
	| { readonly type: "continued"; readonly step: number; readonly messages: readonly Message[] }
	| {
			readonly type: "retry";
			readonly step: number;
			readonly failure: Failure;
			readonly delayMs: number;
	  }
	| {
			readonly type: "fallback";
			readonly step: number;
			readonly from: string;
			readonly to: string;
	  };

/**
 * What a turn ended with, without what it added: its answer's text, how it stopped and why, and
 * what it used. An agent Session records and returns this; the turn's messages and Steps are in
 * its log once. A `Turn` is one, so a record that holds more reads as one with the rest ignored.
 */
export type TurnResult =
	| (ResultBase & { readonly stop: "end" | "stopped"; readonly failure?: undefined })
	| (ResultBase & { readonly stop: "failed" | "aborted" | "limit"; readonly failure: Failure });

type ResultBase = {
	readonly text: string;
	readonly meta: Pick<TurnMeta, "usage" | "cost" | "timing">;
};

/** The result of `turn`, or of a recorded result that holds more: its result's fields alone. */
export function turnResult(turn: TurnResult): TurnResult {
	const { usage, cost, timing } = turn.meta;
	const meta = { usage, cost, timing };
	const { text } = turn;
	if (turn.stop === "failed" || turn.stop === "aborted" || turn.stop === "limit")
		return { text, stop: turn.stop, failure: turn.failure, meta };
	return { text, stop: turn.stop, meta };
}

// Open objects: a result recorded with more fields (a whole `Turn`) reads, the rest ignored.
const open = (properties: JsonObject, required: readonly string[]): JsonObject => ({
	type: "object",
	properties,
	required: [...required],
});
const resultFields = {
	text: { type: "string" },
	meta: open({ usage: usageJsonSchema, cost: costJsonSchema, timing: timingJsonSchema }, [
		"usage",
		"cost",
		"timing",
	]),
};

/**
 * A turn's result as it is recorded, checked as it is read back. Its objects are open, so a record
 * holding more (a whole `Turn`) passes with its extra fields; `turnResult` keeps the result's own.
 */
export const turnResultSchema: Schema<TurnResult, TurnResult> = dataSchema<TurnResult>({
	oneOf: [
		open({ ...resultFields, stop: { enum: ["end", "stopped"] } }, ["text", "meta", "stop"]),
		open(
			{
				...resultFields,
				stop: { enum: ["failed", "aborted", "limit"] },
				failure: failureJsonSchema,
			},
			["text", "meta", "stop", "failure"],
		),
	],
});
