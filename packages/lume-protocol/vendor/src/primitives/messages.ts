import type { AssetInputPart } from "./assets";
import type { EncodedBinary, ProtocolValue } from "./values";

export type MessageRole = "system" | "user" | "assistant" | "tool";

export type MessagePart =
	| { readonly type: "text"; readonly text: string }
	| AssetInputPart
	| {
			readonly type: "binary";
			readonly binary: EncodedBinary;
			readonly name?: string;
	  }
	| {
			readonly type: "tool_call";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly input: ProtocolValue;
	  }
	| {
			readonly type: "tool_result";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly output: ProtocolValue;
			readonly isError: boolean;
	  }
	| { readonly type: "value"; readonly value: ProtocolValue };

export interface ProtocolMessage {
	readonly role: MessageRole;
	readonly content: string | readonly MessagePart[];
}
