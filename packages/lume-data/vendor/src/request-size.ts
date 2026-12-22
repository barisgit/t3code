// The size a model request carries for a history: one rule for its media, which a request
// measure and a compaction's keep estimate both read, so neither counts an attachment the other
// leaves out.
import type { Message } from "./message";
import type { ToolResultMedia } from "./tool-result";

/** `data:` and `;base64,` around a data URL's media type and payload. */
const DATA_URL_FRAME = "data:;base64,".length;

/**
 * The characters a request carries for the images and files of `messages`: an inline image or
 * file part as its JSON, its data URL among it, and each item a user message or tool result
 * stored by reference as the model layer sends it, its bytes in a base64 data URL.
 */
export function mediaChars(messages: readonly Message[]): number {
	let chars = storedMediaChars(messages);
	for (const message of messages)
		for (const part of message.content)
			if (part.type === "image" || part.type === "file") chars += JSON.stringify(part).length;
	return chars;
}

/**
 * The characters a request carries for `messages`: their JSON, and each item a user message or
 * tool result stored by reference as {@link mediaChars} counts it, since the history names it only.
 */
export function messageChars(messages: readonly Message[]): number {
	return JSON.stringify(messages).length + storedMediaChars(messages);
}

function storedMediaChars(messages: readonly Message[]): number {
	let chars = 0;
	for (const message of messages)
		for (const part of message.content) {
			if (part.type === "media") chars += sent(part);
			else if (part.type === "tool-result")
				for (const item of part.media ?? []) chars += sent(item);
		}
	return chars;
}

/** A stored item as a request sends it: its bytes base64-encoded in a data URL. */
function sent(item: ToolResultMedia): number {
	return DATA_URL_FRAME + item.mediaType.length + Math.ceil(item.byteLength / 3) * 4;
}
