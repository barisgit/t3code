// The cut of a text that is over a byte or line limit: which part is kept, which lines that part
// covers, and where a notice goes. The words of the notice, and storing the whole text, belong to
// the caller.
//
// A line is a `\n`-separated piece of the text; a final `\n` does not start another line. Line
// numbers are 1-based. The limits bound the kept text; a notice comes on top.

const NOT_ASCII = /[^\0-\x7f]/;
const utf8 = new TextEncoder();
const decoder = new TextDecoder();

/** Which part of an over-limit text the model reads. */
export type CutKeep = "start" | "end" | "both";

/**
 * Where a cut put its notice in the kept text and how much of the whole text it stands for, so a
 * reader can restate the cut without parsing the notice.
 */
export interface CutFact {
	/** Zero-based index of the notice line in the kept text. */
	readonly noticeLine: number;
	/** Lines of the whole text of which the kept text holds no character. */
	readonly omittedLines: number;
}

export interface OutputLimits {
	readonly maxBytes: number;
	readonly maxLines: number;
}

/** A kept piece of the text: whole lines, or part of one line too long for the byte limit. */
export type CutSegment =
	| {
			readonly kind: "lines";
			readonly text: string;
			readonly first: number;
			readonly last: number;
	  }
	| {
			readonly kind: "part";
			readonly text: string;
			readonly line: number;
			readonly bytes: number;
			readonly lineBytes: number;
	  };

export interface OutputCut {
	readonly totalLines: number;
	/** Kept from the start of the text; absent when only the end is kept. */
	readonly start?: CutSegment;
	/** Kept from the end of the text; absent when only the start is kept. */
	readonly end?: CutSegment;
	/** The byte limit, not the line limit, stopped a whole-line segment. */
	readonly byteLimited: boolean;
	/** Whole lines shown from the start of the text. */
	readonly shownLines: number;
}

interface SideLimits {
	readonly bytes: number;
	readonly lines: number;
}

interface Side {
	readonly segment?: CutSegment;
	readonly byteLimited: boolean;
}

/** Cuts `text` to the limits, or returns `undefined` when it already fits. */
export function cutOutput(
	text: string,
	limits: OutputLimits,
	keep: CutKeep,
): OutputCut | undefined {
	const lines = text.split("\n");
	const endsWithNewline = text.endsWith("\n");
	if (endsWithNewline) lines.pop();
	// The final newline ends the last line and is not counted, so a text that
	// fits without it is left unchanged and a cut always hides part of a line.
	const content = endsWithNewline ? text.slice(0, -1) : text;
	// An ASCII line and its clipped parts can share one scan instead of repeatedly encoding it.
	const measure = lines.length === 1 && !NOT_ASCII.test(content) ? asciiBytes : utf8Bytes;
	if (lines.length <= limits.maxLines && measure(content) <= limits.maxBytes) return undefined;

	// For `both`, each side gets half of each limit; the start side takes the
	// odd unit so the two halves add up to the limit.
	const whole = { bytes: limits.maxBytes, lines: limits.maxLines };
	const startHalf = { bytes: Math.ceil(whole.bytes / 2), lines: Math.ceil(whole.lines / 2) };
	const endHalf = { bytes: Math.floor(whole.bytes / 2), lines: Math.floor(whole.lines / 2) };

	const start =
		keep === "end" ? undefined : takeStart(lines, keep === "start" ? whole : startHalf, measure);
	const end =
		keep === "start"
			? undefined
			: takeEnd(lines, endsWithNewline, keep === "end" ? whole : endHalf, measure);

	return {
		totalLines: lines.length,
		...(start?.segment === undefined ? {} : { start: start.segment }),
		...(end?.segment === undefined ? {} : { end: end.segment }),
		byteLimited: start?.byteLimited === true || end?.byteLimited === true,
		shownLines: start?.segment?.kind === "lines" ? start.segment.last : 0,
	};
}

function takeStart(
	lines: readonly string[],
	limits: SideLimits,
	measure: (value: string) => number,
): Side {
	let count = 0;
	let bytes = 0;

	while (count < lines.length && count < limits.lines) {
		const add = measure(lines[count] ?? "") + (count > 0 ? 1 : 0);
		if (bytes + add > limits.bytes) break;
		bytes += add;
		count++;
	}

	const byteLimited = count < lines.length && count < limits.lines;
	if (count > 0) {
		return {
			segment: {
				kind: "lines",
				text: lines.slice(0, count).join("\n"),
				first: 1,
				last: count,
			},
			byteLimited,
		};
	}
	if (limits.lines === 0 || lines.length === 0) return { byteLimited: false };

	// Line 1 alone is over the byte limit: show its first bytes.
	const line = lines[0] ?? "";
	const part = clipUtf8(line, limits.bytes);
	return {
		segment: {
			kind: "part",
			text: part,
			line: 1,
			bytes: measure(part),
			lineBytes: measure(line),
		},
		byteLimited: false,
	};
}

function takeEnd(
	lines: readonly string[],
	endsWithNewline: boolean,
	limits: SideLimits,
	measure: (value: string) => number,
): Side {
	let count = 0;
	let bytes = 0;

	while (count < lines.length && count < limits.lines) {
		const line = lines[lines.length - 1 - count] ?? "";
		// Each kept line pays for one newline: the one after it, or, for the last
		// line of a text without a final newline, the one before it. Without that
		// separator a `both` cut could show every line of a text one byte over.
		const add = measure(line) + 1;
		if (bytes + add > limits.bytes) break;
		bytes += add;
		count++;
	}

	const byteLimited = count < lines.length && count < limits.lines;
	if (count > 0) {
		const text = lines.slice(lines.length - count).join("\n") + (endsWithNewline ? "\n" : "");
		return {
			segment: { kind: "lines", text, first: lines.length - count + 1, last: lines.length },
			byteLimited,
		};
	}
	if (limits.lines === 0 || lines.length === 0) return { byteLimited: false };

	// The last line alone is over the byte limit: show its last bytes.
	const line = lines[lines.length - 1] ?? "";
	const part = clipUtf8End(line, limits.bytes);
	return {
		segment: {
			kind: "part",
			text: part,
			line: lines.length,
			bytes: measure(part),
			lineBytes: measure(line),
		},
		byteLimited: false,
	};
}

/** Longest suffix of `value` whose UTF-8 encoding fits in `maxBytes`, starting at a character boundary. */
function clipUtf8End(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Number.isInteger(maxBytes) && value.length > maxBytes) {
		// An ASCII suffix already fills the byte budget, regardless of what precedes it.
		const suffix = value.slice(-maxBytes);
		// Decode only the kept bytes so the preview doesn't retain the original string.
		if (!NOT_ASCII.test(suffix)) return decoder.decode(utf8.encode(suffix));
	}
	const encoded = utf8.encode(value);
	if (encoded.byteLength <= maxBytes) return value;

	let start = encoded.byteLength - maxBytes;
	// Skip UTF-8 continuation bytes (0b10xxxxxx) so the suffix starts on a character.
	while (start < encoded.byteLength && ((encoded[start] ?? 0) & 0xc0) === 0x80) start++;
	return decoder.decode(encoded.subarray(start));
}

/** The kept text with the notice where text was removed. */
export function renderCut(cut: OutputCut, notice: string): string {
	return [cut.start?.text, notice, cut.end?.text].filter((part) => part !== undefined).join("\n");
}

/** The structured fact of `cut` as {@link renderCut} lays it out. */
export function cutFact(cut: OutputCut): CutFact {
	const { start, end } = cut;
	const head = keptLineRange(start);
	const tail = keptLineRange(end);

	// The two kept ranges overlap only when both ends show parts of one long line.
	let keptLines = 0;
	if (head !== undefined) keptLines += head[1] - head[0] + 1;
	if (tail !== undefined) keptLines += tail[1] - tail[0] + 1;
	if (head !== undefined && tail !== undefined) {
		keptLines -= Math.max(0, Math.min(head[1], tail[1]) - Math.max(head[0], tail[0]) + 1);
	}

	return {
		noticeLine: noticeLineOf(start),
		omittedLines: cut.totalLines - keptLines,
	};
}

/**
 * The first and last line `segment` keeps. A part too short for one whole character is empty
 * and keeps nothing of its line. Whole lines are kept even when empty.
 */
function keptLineRange(segment: CutSegment | undefined): [number, number] | undefined {
	if (segment === undefined) return undefined;
	if (segment.kind === "lines") return [segment.first, segment.last];
	return segment.text === "" ? undefined : [segment.line, segment.line];
}

/**
 * The notice follows the start part, which is whole lines or one partial line; an empty partial
 * line still takes a line of the rendered text.
 */
function noticeLineOf(start: CutSegment | undefined): number {
	if (start === undefined) return 0;
	return start.kind === "lines" ? start.last - start.first + 1 : 1;
}

function utf8Bytes(value: string): number {
	return utf8.encode(value).byteLength;
}

function asciiBytes(value: string): number {
	return value.length;
}

/** Longest prefix of `value` whose UTF-8 encoding fits in `maxBytes`, at a character boundary. */
export function clipUtf8(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (value.length * 3 <= maxBytes) return value;
	const bytes = new Uint8Array(maxBytes);
	const { read, written } = utf8.encodeInto(value, bytes);
	// A clipped ASCII prefix can be detached without altering any code units.
	if (read < value.length && read === written) return decoder.decode(bytes.subarray(0, written));
	return value.slice(0, read);
}

/** The configured byte limit as people say it: `50 KiB`, `64 MiB`, or `51,201-byte`. */
export function formatByteLimit(maxBytes: number): string {
	const MiB = 1024 * 1024;
	if (maxBytes % MiB === 0) return `${formatCount(maxBytes / MiB)} MiB`;
	if (maxBytes % 1024 === 0) return `${formatCount(maxBytes / 1024)} KiB`;
	return `${formatCount(maxBytes)}-byte`;
}

const counts = new Intl.NumberFormat("en-US");

/** A count with thousands separators, as every model-facing limit message writes it. */
export function formatCount(value: number): string {
	return counts.format(value);
}

/** What is shown, after `[Showing `. */
export function describeShown(cut: OutputCut, limits: OutputLimits): string {
	const total = formatCount(cut.totalLines);
	const limit = cut.byteLimited ? ` (${formatByteLimit(limits.maxBytes)} limit)` : "";
	const range = (segment: { first: number; last: number }) =>
		`${formatCount(segment.first)}–${formatCount(segment.last)}`;
	const { start, end } = cut;

	if (start !== undefined && end === undefined) {
		return start.kind === "lines"
			? `lines ${range(start)} of ${total}${limit}`
			: describePart("first", start);
	}
	if (end !== undefined && start === undefined) {
		return end.kind === "lines"
			? `the last ${formatCount(end.last - end.first + 1)} of ${total} lines${limit}`
			: describePart("last", end);
	}
	if (start === undefined || end === undefined) return `0 of ${total} lines`;

	if (start.kind === "lines" && end.kind === "lines") {
		return `lines ${range(start)} and ${range(end)} of ${total}${limit}`;
	}
	if (start.kind === "part" && end.kind === "part" && start.line === end.line) {
		return `the first ${formatCount(start.bytes)} and the last ${formatCount(end.bytes)} bytes of line ${formatCount(start.line)}, which is ${formatCount(start.lineBytes)} bytes long`;
	}
	const head =
		start.kind === "lines"
			? `lines ${range(start)} of ${total}${limit}`
			: `${describePart("first", start)},`;
	const tail =
		end.kind === "lines" ? `lines ${range(end)} of ${total}${limit}` : describePart("last", end);
	return `${head} and ${tail}`;
}

function describePart(
	side: "first" | "last",
	part: { bytes: number; line: number; lineBytes: number },
): string {
	return `the ${side} ${formatCount(part.bytes)} bytes of line ${formatCount(part.line)}, which is ${formatCount(part.lineBytes)} bytes long`;
}
