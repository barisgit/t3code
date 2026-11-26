import { createUuidV7 } from "./ids";
import type { Json } from "./json";
import { dataSchema, fields, type Schema } from "./schema";
import { type ToolResultMedia, toolResultMediaJsonSchema } from "./tool-result";

/** The three fields a model step reads of a tool. Runnable tools extend it. */
export interface ToolOffer {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Schema<unknown>;
}

// Every message carries a stable id, minted once and never written into its text.

export type UserPart =
	| { readonly type: "text"; readonly text: string }
	| UserMediaPart
	| { readonly type: "image"; readonly url: string; readonly mediaType: string }
	| {
			readonly type: "file";
			readonly url: string;
			readonly mediaType: string;
			readonly name?: string;
	  };

/**
 * Media a user message names by reference, as a tool result names its media: the host stored the
 * bytes in the Session's family, and the model step reads them through its media reader.
 */
export type UserMediaPart = { readonly type: "media" } & ToolResultMedia;

export type AssistantPart =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "reasoning"; readonly text: string; readonly signature?: string }
	| {
			readonly type: "tool-call";
			readonly callId: string;
			readonly tool: string;
			readonly input: Json;
	  };

/** What the model reads of a tool result: the projection, after the cap and masking. */
export type ToolResultPart = {
	readonly type: "tool-result";
	readonly callId: string;
	readonly tool: string;
	readonly text: string;
	/** The result's media, by reference, for a model that takes them natively. */
	readonly media?: readonly ToolResultMedia[];
	readonly isError?: true;
	/** Characters cut at the model boundary; the full value stays with the caller or the Call. */
	readonly truncated?: number;
};

export type Message =
	| { readonly id: string; readonly role: "user"; readonly content: readonly UserPart[] }
	| {
			readonly id: string;
			readonly role: "assistant";
			readonly content: readonly AssistantPart[];
			readonly origin: Origin;
	  }
	| { readonly id: string; readonly role: "tool"; readonly content: readonly ToolResultPart[] };

/** Stamped by the model step on each assistant message; replay reads it as data. */
export type Origin = {
	readonly model: string;
	readonly account?: string;
	readonly responseId?: string;
	/** What the provider needs to accept this message again (encrypted reasoning, item ids), kept verbatim. */
	readonly replay?: Json;
};

/** A user message with a fresh id; a string becomes one text part. */
export function user(content: string | readonly UserPart[]): Message {
	return {
		id: createUuidV7(),
		role: "user",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
	};
}

const text = { type: "string" } as const;

const userPartJsonSchema = {
	oneOf: [
		fields({ type: { const: "text" }, text }, ["type", "text"]),
		fields({ type: { const: "media" }, ...toolResultMediaJsonSchema.properties }, [
			"type",
			...toolResultMediaJsonSchema.required,
		]),
		fields({ type: { const: "image" }, url: text, mediaType: text }, ["type", "url", "mediaType"]),
		fields({ type: { const: "file" }, url: text, mediaType: text, name: text }, [
			"type",
			"url",
			"mediaType",
		]),
	],
};

const assistantPartJsonSchema = {
	oneOf: [
		fields({ type: { const: "text" }, text }, ["type", "text"]),
		fields({ type: { const: "reasoning" }, text, signature: text }, ["type", "text"]),
		fields({ type: { const: "tool-call" }, callId: text, tool: text, input: {} }, [
			"type",
			"callId",
			"tool",
			"input",
		]),
	],
};

const toolResultPartJsonSchema = fields(
	{
		type: { const: "tool-result" },
		callId: text,
		tool: text,
		text,
		media: { type: "array", items: toolResultMediaJsonSchema },
		isError: { const: true },
		truncated: { type: "number" },
	},
	["type", "callId", "tool", "text"],
);

const originJsonSchema = fields({ model: text, account: text, responseId: text, replay: {} }, [
	"model",
]);

/** The JSON Schema of a {@link Message}; a step's and a turn's schemas embed it. */
export const messageJsonSchema = {
	oneOf: [
		fields(
			{ id: text, role: { const: "user" }, content: { type: "array", items: userPartJsonSchema } },
			["id", "role", "content"],
		),
		fields(
			{
				id: text,
				role: { const: "assistant" },
				content: { type: "array", items: assistantPartJsonSchema },
				origin: originJsonSchema,
			},
			["id", "role", "content", "origin"],
		),
		fields(
			{
				id: text,
				role: { const: "tool" },
				content: { type: "array", items: toolResultPartJsonSchema },
			},
			["id", "role", "content"],
		),
	],
};

/** A message as it is recorded, checked as it is read back. */
export const messageSchema: Schema<Message> = dataSchema<Message>(messageJsonSchema);
