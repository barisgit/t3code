/**
 * Host-authored ranges of a user message's string content: half-open UTF-16 offsets, ascending and
 * disjoint, each within the content. Clients present the ranges and never parse the text for them.
 */
export interface MessageContext {
	readonly v: 1;
	readonly spans: readonly ContextSpan[];
}

/**
 * The most characters a context range's label holds. The published schema carries the same number
 * as `@maxLength` on {@link ContextSpan.label}, which a tag cannot take from this constant;
 * `test/message-context.test.ts` fails when the two differ.
 */
export const MAX_CONTEXT_LABEL_LENGTH = 80;

/** One host-authored range of a message's content. */
export interface ContextSpan {
	readonly start: number;
	readonly end: number;
	/**
	 * What a client calls the range's author, such as the providing extension's display name, at
	 * most {@link MAX_CONTEXT_LABEL_LENGTH} characters.
	 *
	 * @maxLength 80
	 */
	readonly label?: string;
}

/** Whether `value` is a label a range may carry: text of at most `MAX_CONTEXT_LABEL_LENGTH` characters. */
export function isContextLabel(value: unknown): value is string {
	if (typeof value !== "string") return false;
	// UTF-16 units are never fewer than characters, so a short string needs no count.
	if (value.length <= MAX_CONTEXT_LABEL_LENGTH) return true;

	let count = 0;
	for (const _ of value) if (++count > MAX_CONTEXT_LABEL_LENGTH) return false;
	return true;
}

/** `label` cut to its first `MAX_CONTEXT_LABEL_LENGTH` characters, never inside a surrogate pair. */
export function clipContextLabel(label: string): string {
	return isContextLabel(label)
		? label
		: Array.from(label).slice(0, MAX_CONTEXT_LABEL_LENGTH).join("");
}

/**
 * One run of a user message's text: host-authored context, or the user's own words. A context run
 * carries the label its range recorded, when it recorded one.
 */
export interface MessageSegment {
	readonly text: string;
	readonly context: boolean;
	readonly label?: string;
}

/**
 * Splits a user message's `content` at the host-authored ranges of its entry's `context`, in
 * order, covering all of the text. A range that does not fit (out of order, empty, or past the end
 * of the text) ends the split there: it and everything after it is returned as the user's own
 * text, so a damaged or truncated entry still shows all its words and never hides any.
 */
export function messageSegments(
	content: string,
	context: MessageContext | undefined,
): readonly MessageSegment[] {
	const segments: MessageSegment[] = [];
	let at = 0;
	for (const { start, end, label } of context?.v === 1 ? context.spans : []) {
		if (!Number.isInteger(start) || !Number.isInteger(end)) break;
		if (start < at || end <= start || end > content.length) break;
		if (start > at) segments.push({ text: content.slice(at, start), context: false });
		segments.push({
			text: content.slice(start, end),
			context: true,
			...(isContextLabel(label) ? { label } : {}),
		});
		at = end;
	}
	if (at < content.length) segments.push({ text: content.slice(at), context: false });
	return segments;
}

/** The user's own words of a message: `content` without the ranges of its entry's `context`. */
export function userText(content: string, context: MessageContext | undefined): string {
	return messageSegments(content, context)
		.filter((segment) => !segment.context)
		.map((segment) => segment.text)
		.join("");
}

/** The part of a message `userTextParts` reads: any part shape with a `type`, text parts have `text`. */
export interface ReadablePart {
	readonly type: string;
	readonly text?: string;
}

/**
 * The user's own words of each text part of a message, in order. A message with durable assets
 * projects as parts, the text the user sent first; the entry's `context` ranges index that first
 * part, so only it is stripped and every other text part is returned whole.
 */
export function userTextParts(
	content: string | readonly ReadablePart[],
	context: MessageContext | undefined,
): readonly string[] {
	if (typeof content === "string") return [userText(content, context)];
	return content.flatMap((part, index) =>
		part.type === "text" && part.text !== undefined
			? [index === 0 ? userText(part.text, context) : part.text]
			: [],
	);
}

/** The fields of a message entry that decide whether, and as what, the user typed it. */
export interface TypedMessageEntry {
	readonly message: {
		readonly role: string;
		readonly content: string | readonly ReadablePart[];
	};
	readonly display?: boolean;
	readonly announcementEntryId?: string;
	readonly wakeEntryId?: string;
	readonly skillReference?: { readonly name: string; readonly args?: string };
	readonly context?: MessageContext;
}

/**
 * What the user typed for a message entry they sent, or undefined for any other. Reminders and
 * extension messages are announcements or wakes, background reports carry a wake, and hidden
 * messages were never shown: none of them was typed. A skill reference reads as the command that
 * sent it, and host context added at delivery is not what the user typed.
 */
export function typedMessageText(entry: TypedMessageEntry): string | undefined {
	if (entry.message.role !== "user") return undefined;
	if (
		entry.display === false ||
		entry.announcementEntryId !== undefined ||
		entry.wakeEntryId !== undefined
	)
		return undefined;

	const skill = entry.skillReference;
	if (skill !== undefined)
		return `/skill:${skill.name}${skill.args === undefined ? "" : ` ${skill.args}`}`;

	return userTextParts(entry.message.content, entry.context).join("\n");
}
