import { type Failure, failureJsonSchema } from "./failure";
import type { Json } from "./json";
import { dataSchema, type Schema } from "./schema";

/**
 * Media a tool result names by reference: the tool stored the bytes and `ref` identifies them.
 * This package never sees media bytes; the host's store resolves `ref`.
 */
export type ToolResultMedia = {
	readonly ref: string;
	readonly mediaType: string;
	readonly byteLength: number;
	readonly name?: string;
};

/** A tool result as data: the whole value for code, apart from what the model reads. */
export type ToolResultData = {
	readonly value: Json;
	/** Media the tool stored, by reference. */
	readonly media?: readonly ToolResultMedia[];
	/** How many media the tool left out because of a bound. */
	readonly omittedMedia?: number;
	readonly failure?: Failure;
	/** The effect may have happened but its result is not known. */
	readonly unknown?: true;
	readonly target?: string;
	/** In a Session: the model stopped waiting; the result arrives later in the inbox. */
	readonly released?: true;
};

/** The JSON Schema of a {@link ToolResultMedia}; a tool-result part embeds it. */
export const toolResultMediaJsonSchema = {
	type: "object",
	properties: {
		ref: { type: "string" },
		mediaType: { type: "string" },
		byteLength: { type: "integer", minimum: 0 },
		name: { type: "string" },
	},
	required: ["ref", "mediaType", "byteLength"],
	additionalProperties: false,
} as const;

/** The data form of a tool result, as a kernel stores a tool Call's outcome. */
export const toolResultSchema: Schema<ToolResultData> = dataSchema<ToolResultData>({
	type: "object",
	properties: {
		value: {},
		media: { type: "array", items: toolResultMediaJsonSchema },
		omittedMedia: { type: "integer", minimum: 0 },
		failure: failureJsonSchema,
		unknown: { const: true },
		target: { type: "string" },
		released: { const: true },
	},
	required: ["value"],
	additionalProperties: false,
});
