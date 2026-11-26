import { type Failure, failureJsonSchema } from "./failure";
import { type Message, messageJsonSchema } from "./message";
import { dataSchema, fields, type Schema } from "./schema";
import {
	type Cost,
	costJsonSchema,
	type Step,
	type StepMeta,
	stepJsonSchema,
	stepMetaJsonSchema,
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

const texts = { type: "array", items: { type: "string" } } as const;
const messages = { type: "array", items: messageJsonSchema };
const turnMetaJsonSchema = fields(
	{
		models: texts,
		accounts: texts,
		thinking: texts,
		usage: usageJsonSchema,
		cost: costJsonSchema,
		timing: timingJsonSchema,
		steps: { type: "array", items: stepMetaJsonSchema },
		attempts: { type: "array", items: stepMetaJsonSchema },
	},
	["models", "accounts", "thinking", "usage", "cost", "timing", "steps", "attempts"],
);
const turnFields = {
	text: { type: "string" },
	messages,
	steps: { type: "array", items: stepJsonSchema },
	meta: turnMetaJsonSchema,
};
const turnRequired = ["text", "messages", "unjoined", "steps", "meta", "stop"];

/**
 * An untyped turn as it is recorded, checked as it is read back: one that ended `end` joined every
 * steer and holds no answer (JSON drops its `undefined` output).
 */
export const turnSchema: Schema<Turn> = dataSchema<Turn>({
	oneOf: [
		fields(
			{ ...turnFields, stop: { const: "end" }, unjoined: { type: "array", maxItems: 0 } },
			turnRequired,
		),
		fields({ ...turnFields, stop: { const: "stopped" }, unjoined: messages }, turnRequired),
		fields(
			{
				...turnFields,
				stop: { enum: ["failed", "aborted", "limit"] },
				unjoined: messages,
				failure: failureJsonSchema,
			},
			[...turnRequired, "failure"],
		),
	],
});
