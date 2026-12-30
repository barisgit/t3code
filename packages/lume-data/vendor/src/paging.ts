/** Largest file `read` loads, and largest text one `read` returns. */
export const READ_MAX_BYTES = 16 * 1024 * 1024;

export interface PageRequest {
	/** 1-based first line; negative counts from the end (`-1` is the last line); never 0. */
	readonly offset?: number | undefined;
	/** Positive number of lines. */
	readonly limit?: number | undefined;
	/**
	 * Fit the page to this many UTF-8 bytes: it stops before the line that would pass them, so
	 * `lines` is 0 for a non-empty text when even the first line is over. Without it a selection
	 * over {@link READ_MAX_BYTES} fails instead.
	 */
	readonly maxBytes?: number | undefined;
}

export interface TextPage {
	/** The selected lines with their exact bytes, including line endings. */
	readonly text: string;
	/** 1-based number of the first selected line. */
	readonly startLine: number;
	readonly lines: number;
	readonly totalLines: number;
}

/**
 * Selects whole lines of `text` for the `read` tools and the SDK's `ctx.read`, so every path pages
 * alike. A trailing newline ends the last line rather than starting another.
 * `name` is the path shown in errors. Throws for an invalid request, an offset past the
 * end, or a selection over {@link READ_MAX_BYTES}.
 */
export function pageText(text: string, request: PageRequest, name: string): TextPage {
	const { offset, limit, maxBytes } = request;
	assertValid(offset, limit);

	const starts = lineStarts(text);
	const totalLines = starts.length;
	// The first line of an empty text is not past its end, so a default read never fails.
	if (offset !== undefined && offset > Math.max(totalLines, 1))
		throw new Error(
			`Offset ${offset} is past the end of ${name}, which has ${formatCount(totalLines)} ${totalLines === 1 ? "line" : "lines"}.`,
		);

	const startLine = firstLine(offset, totalLines);
	const wanted = Math.min(totalLines, limit === undefined ? totalLines : startLine - 1 + limit);
	const lineStart = (line: number) => (line > totalLines ? text.length : (starts[line - 1] ?? 0));
	const endLine =
		maxBytes === undefined ? wanted : fitLines(text, lineStart, startLine, wanted, maxBytes);
	const lines = Math.max(0, endLine - startLine + 1);
	const page = lines === 0 ? "" : text.slice(lineStart(startLine), lineStart(endLine + 1));

	// UTF-8 is at most three bytes per UTF-16 unit, so short pages skip the encode.
	if (maxBytes === undefined && page.length * 3 > READ_MAX_BYTES) {
		const bytes = utf8ByteLength(page);
		if (bytes > READ_MAX_BYTES)
			throw new Error(
				`Reading ${name} would return ${formatCount(bytes)} bytes, over the 16 MiB read result limit. Pass offset and limit to read fewer lines.`,
			);
	}

	return { text: page, startLine, lines, totalLines };
}

/** The error text for a file over {@link READ_MAX_BYTES}; `size` when known. */
export function readFileTooLargeMessage(path: string, size: number | undefined): string {
	const subject = size === undefined ? `${path} is` : `${path} is ${formatCount(size)} bytes,`;
	return `${subject} over the 16 MiB read limit for files. Search it with grep, or print a line range with a shell command such as sed -n '1,2000p'.`;
}

/** The 1-based line `offset` names; a negative offset before the first line clamps to it. */
function firstLine(offset: number | undefined, totalLines: number): number {
	if (offset === undefined) return 1;
	if (offset > 0) return offset;
	return Math.max(1, totalLines + offset + 1);
}

function assertValid(offset: number | undefined, limit: number | undefined): void {
	if (offset !== undefined && (!Number.isSafeInteger(offset) || offset === 0))
		throw new Error("offset must be a non-zero integer: 1 is the first line, -1 the last.");
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
		throw new Error("limit must be a positive integer number of lines.");
}

/** Index of the first character of every line. */
function lineStarts(text: string): number[] {
	const starts: number[] = [];
	if (text !== "") starts.push(0);
	for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1))
		if (index + 1 < text.length) starts.push(index + 1);
	return starts;
}

/**
 * The last line of `startLine..wanted` that fits `maxBytes`, `startLine - 1` when none does. Walks
 * only the lines that fit, so the cost is bounded by `maxBytes`.
 */
function fitLines(
	text: string,
	lineStart: (line: number) => number,
	startLine: number,
	wanted: number,
	maxBytes: number,
): number {
	let bytes = 0;
	let fitted = startLine - 1;
	while (fitted < wanted) {
		bytes += utf8ByteLength(text.slice(lineStart(fitted + 1), lineStart(fitted + 2)));
		if (bytes > maxBytes) break;
		fitted += 1;
	}
	return fitted;
}

function utf8ByteLength(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

function formatCount(value: number): string {
	return value.toLocaleString("en-US");
}
