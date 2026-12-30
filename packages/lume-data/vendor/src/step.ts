import { type Failure, failureJsonSchema } from "./failure";
import type { Json } from "./json";
import { type Message, messageJsonSchema } from "./message";
import { dataSchema, fields, type Schema } from "./schema";

// What served a step and what it cost.

/** The model's reported counts, distinct from the numerical estimates used for arithmetic. */
export type ReportedUsage = {
	readonly input: number | null;
	readonly output: number | null;
	readonly reasoning: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	readonly total: number | null;
};

export const UNKNOWN_USAGE: ReportedUsage = {
	input: null,
	output: null,
	reasoning: null,
	cacheRead: null,
	cacheWrite: null,
	total: null,
};

export type Usage = {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly reasoningTokens: number;
	/** Absent in older records or when the producer cannot distinguish missing counts from zero. */
	readonly reported?: ReportedUsage;
};

export type Cost = {
	readonly usd: number;
	/** False when a price was missing for part of the usage. */
	readonly complete: boolean;
};

export type Timing = {
	readonly startedAt: string;
	readonly endedAt: string;
	readonly elapsedMs: number;
	readonly firstOutputMs?: number;
	readonly outputTokensPerSecond?: number;
};

/** A window as the provider reports it; no five-hour or weekly window is assumed. */
export type QuotaWindow = {
	readonly id: string;
	readonly meter?: string;
	readonly durationMs?: number;
	readonly usedFraction: number;
	readonly resetsAt?: string;
	/** Models this meter covers, when the provider definition declares them. */
	readonly models?: readonly string[];
};

export type Quota = {
	readonly provider: string;
	readonly account: string;
	readonly windows: readonly QuotaWindow[];
};

export type StepMeta = {
	readonly model: string;
	/** Absent when the provider does not say which account served the call. */
	readonly account?: string;
	readonly thinking?: string;
	readonly usage: Usage;
	readonly cost: Cost;
	readonly timing: Timing;
	/** The windows this response reported, when it reported any. */
	readonly quota?: Quota;
};

export type ToolCall = {
	readonly callId: string;
	readonly tool: string;
	readonly input: Json;
	/** Filled by a target-choosing wrap; first-party, never a model-invented field. */
	readonly target?: string;
};

type StepBase = {
	readonly text: string;
	readonly reasoning?: string;
	readonly toolCalls: readonly ToolCall[];
	/** Append verbatim; never rebuild. */
	readonly responseMessages: readonly Message[];
	readonly meta: StepMeta;
};

/**
 * What the model layer proved about a failure beside its kind, for a caller that can go on from it.
 * `media`: the provider refused an image or file the request carried, and refuses every request
 * that carries it. `endpoint`: no response started because the provider's endpoint, `origin` (its
 * scheme, host and port), could not be reached; an HTTP error status is not one. `refusal`: a
 * content filter refused the request or ended the reply, so the same request to the same model is
 * refused again.
 */
export type FailureCause =
	| { readonly kind: "media" }
	| { readonly kind: "refusal" }
	| { readonly kind: "endpoint"; readonly origin: string };

/**
 * One model invocation. A provider or network failure is data, never a throw. `output` is the
 * typed answer: always on a step that ended with `end`, and on `tool-calls` when the reply gave a
 * valid answer beside other tool calls.
 */
export type Step<O = undefined> =
	| (StepBase & {
			readonly stop: "end";
			readonly output: O;
			readonly failure?: undefined;
			readonly cause?: undefined;
	  })
	| (StepBase & {
			readonly stop: "tool-calls";
			readonly output?: O | undefined;
			readonly failure?: undefined;
			readonly cause?: undefined;
	  })
	| (StepBase & {
			readonly stop: "length";
			readonly output?: undefined;
			readonly failure?: undefined;
			readonly cause?: undefined;
	  })
	| (StepBase & {
			readonly stop: "error" | "aborted";
			readonly output?: undefined;
			readonly failure: Failure;
			readonly cause?: FailureCause;
	  });

const number = { type: "number" } as const;
const text = { type: "string" } as const;

const count = { type: ["number", "null"] } as const;

const usageJsonSchema = fields(
	{
		inputTokens: number,
		outputTokens: number,
		cacheReadTokens: number,
		cacheWriteTokens: number,
		reasoningTokens: number,
		reported: fields(
			{
				input: count,
				output: count,
				reasoning: count,
				cacheRead: count,
				cacheWrite: count,
				total: count,
			},
			["input", "output", "reasoning", "cacheRead", "cacheWrite", "total"],
		),
	},
	["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"],
);
const costJsonSchema = fields({ usd: number, complete: { type: "boolean" } }, ["usd", "complete"]);
const timingJsonSchema = fields(
	{
		startedAt: text,
		endedAt: text,
		elapsedMs: number,
		firstOutputMs: number,
		outputTokensPerSecond: number,
	},
	["startedAt", "endedAt", "elapsedMs"],
);
const quotaJsonSchema = fields(
	{
		provider: text,
		account: text,
		windows: {
			type: "array",
			items: fields(
				{
					id: text,
					meter: text,
					durationMs: number,
					usedFraction: number,
					resetsAt: text,
					models: { type: "array", items: text },
				},
				["id", "usedFraction"],
			),
		},
	},
	["provider", "account", "windows"],
);

/** The JSON Schema of a {@link StepMeta}; a turn's meta embeds it. */
const stepMetaJsonSchema = fields(
	{
		model: text,
		account: text,
		thinking: text,
		usage: usageJsonSchema,
		cost: costJsonSchema,
		timing: timingJsonSchema,
		quota: quotaJsonSchema,
	},
	["model", "usage", "cost", "timing"],
);

export { costJsonSchema, timingJsonSchema, usageJsonSchema };

const toolCallJsonSchema = fields({ callId: text, tool: text, input: {}, target: text }, [
	"callId",
	"tool",
	"input",
]);

const stepFields = {
	text,
	reasoning: text,
	toolCalls: { type: "array", items: toolCallJsonSchema },
	responseMessages: { type: "array", items: messageJsonSchema },
	meta: stepMetaJsonSchema,
};
const stepRequired = ["text", "toolCalls", "responseMessages", "meta", "stop"];

const causeJsonSchema = {
	oneOf: [
		fields({ kind: { const: "media" } }, ["kind"]),
		fields({ kind: { const: "endpoint" }, origin: text }, ["kind", "origin"]),
	],
};

/** The JSON Schema of a {@link Step}: the stop decides whether a failure or an output is there. */
const stepJsonSchema = {
	oneOf: [
		fields({ ...stepFields, stop: { enum: ["end", "tool-calls"] }, output: {} }, stepRequired),
		fields({ ...stepFields, stop: { const: "length" } }, stepRequired),
		fields(
			{
				...stepFields,
				stop: { enum: ["error", "aborted"] },
				failure: failureJsonSchema,
				cause: causeJsonSchema,
			},
			[...stepRequired, "failure"],
		),
	],
};

/**
 * A model step as it is recorded, checked as it is read back. Its typed answer is any JSON, so a
 * reader that needs its type checks `output` with the answer's own schema.
 */
export const stepSchema: Schema<Step<unknown>> = dataSchema<Step<unknown>>(stepJsonSchema);
