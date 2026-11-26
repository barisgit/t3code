import { dataSchema, type Schema } from "./schema";

/** Every kind of failure, in one table: the type and the recorded form's schema both follow it. */
export const FAILURE_KINDS = [
	"auth",
	"rate_limit",
	"quota",
	"overflow",
	"timeout",
	"unreachable",
	"invalid_request",
	"invalid_output",
	"provider",
	"aborted",
	"tool",
	"harness",
	"unknown_outcome",
	"deleted",
	"handed-off",
] as const;

/** The one failure value, used by a step, a turn, a tool result and a Call. */
export type Failure = {
	readonly kind: (typeof FAILURE_KINDS)[number];
	readonly message: string;
	readonly retryable: boolean;
	readonly retryAfterMs?: number;
};

/** The JSON Schema of a {@link Failure}; the tool result's schema embeds it. */
export const failureJsonSchema = {
	type: "object",
	properties: {
		kind: { enum: [...FAILURE_KINDS] },
		message: { type: "string" },
		retryable: { type: "boolean" },
		retryAfterMs: { type: "number", minimum: 0 },
	},
	required: ["kind", "message", "retryable"],
	additionalProperties: false,
} as const;

/** Validates a recorded failure as it is read back. */
export const failureSchema: Schema<Failure> = dataSchema<Failure>(failureJsonSchema);
