// The size a model request carries for a history: one rule for its media, which a request
// measure and a compaction's keep estimate both read, so neither counts an attachment the other
// leaves out.
import type { Message } from "./message";

/**
 * The characters one image or file stands for: 1,600 tokens at four characters each. Providers
 * bill media by its pixels or pages, never by its encoded bytes, and the figure differs by
 * provider and size (a large image is about 1,600 tokens on some, a few hundred on others).
 * Counting the bytes as text would turn one screenshot into millions of tokens.
 */
const MEDIA_CHARS = 6_400;

/**
 * The characters `messages`' images and files stand for in a request: the same allowance for each
 * inline image or file part and each item a user message or tool result stored by reference.
 */
export function mediaChars(messages: readonly Message[]): number {
	let items = 0;
	for (const message of messages)
		for (const part of message.content) {
			if (isMedia(part)) items += 1;
			else if (part.type === "tool-result") items += part.media?.length ?? 0;
		}
	return items * MEDIA_CHARS;
}

/**
 * The characters a request carries for `messages`: their JSON, each image and file as
 * {@link mediaChars} counts it. An assistant message's `origin.replay` is left out, since it holds
 * the reply its content already gives in the provider's own form.
 */
export function messageChars(messages: readonly Message[]): number {
	return JSON.stringify(messages.map(measured)).length + mediaChars(messages);
}

/** `message` as its JSON is measured: without its media and without the provider's replay data. */
function measured(message: Message): unknown {
	if (message.role === "assistant") {
		const { replay: _replay, ...origin } = message.origin;
		return { ...message, origin };
	}
	if (message.role === "user")
		return { ...message, content: message.content.filter((part) => !isMedia(part)) };
	return { ...message, content: message.content.map(({ media: _media, ...part }) => part) };
}

function isMedia({ type }: Message["content"][number]): boolean {
	return type === "image" || type === "file" || type === "media";
}
