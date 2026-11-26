import type { Json } from "@repo/data";
import type { ToolPart } from "./view-types";

/**
 * The most UTF-8 bytes a tool part holds inline of its model-facing text, and, judged on its own,
 * of its recorded value's JSON (`JSON.stringify`). Over it the text keeps a head of at most this
 * many bytes and the value is left out, each with its whole size; `Session.calls({ id })` gives
 * the whole record. A reader's state then grows with the number of tool Calls, not their output.
 * This fold-output rule is fixed by TRANSCRIPT_VERSION, not a configurable resource budget.
 */
export const TOOL_OUTPUT_LIMIT_BYTES = 64 * 1024;

/**
 * The most UTF-8 bytes of a value's JSON kept beside present text before recoverable omission.
 * This fold-output rule is fixed by TRANSCRIPT_VERSION; changing it requires a version bump.
 */
export const TOOL_VALUE_OMISSION_LIMIT_BYTES = 1024;

/** Independently bounded recorded output, without a transcript part's identity or state. */
export type BoundedOutput = Pick<ToolPart, "value" | "valueBytes" | "text" | "textBytes">;

/**
 * Incremental derived output: safety-bounded, without a value over 1 KiB beside present text.
 * Missing incoming fields retain established output, including its omission reason.
 */
export function withOutput(
	part: ToolPart,
	value: Json | undefined,
	text: string | undefined,
): ToolPart {
	let next = part;
	const supplied = value === undefined ? part.value : value;
	if (supplied !== undefined && (value !== undefined || text !== undefined)) {
		const { value: _value, valueBytes: _bytes, valueOmitted: _omitted, ...rest } = next;
		next = {
			...rest,
			...boundedValue(supplied, (text ?? part.text) !== undefined),
		};
	}
	if (text !== undefined) {
		const { text: _text, textBytes: _bytes, ...rest } = next;
		next = { ...rest, ...boundOutput(undefined, text) };
	}
	return next;
}

/** The supplied output under the shared byte rule; missing fields remain absent. */
export function boundOutput(value: Json | undefined, text: string | undefined): BoundedOutput {
	let output: BoundedOutput = {};
	if (value !== undefined) output = boundedValue(value, false);
	if (text !== undefined) output = { ...output, ...boundText(text) };
	return output;
}

/** Model-facing text under the tool output bound: a head and its whole size when over it. */
export function boundText(text: string): { readonly text: string; readonly textBytes?: number } {
	const bytes = utf8Bytes(text);
	return bytes > TOOL_OUTPUT_LIMIT_BYTES ? { text: head(text), textBytes: bytes } : { text };
}

/** The safety bound wins; a recoverable omission has its own neutral reason. */
function boundedValue(
	value: Json,
	textPresent: boolean,
): Pick<ToolPart, "value" | "valueBytes" | "valueOmitted"> {
	const bytes = jsonBytes(value);
	if (bytes > TOOL_OUTPUT_LIMIT_BYTES) return { valueBytes: bytes };
	if (textPresent && bytes > TOOL_VALUE_OMISSION_LIMIT_BYTES) return { valueOmitted: { bytes } };
	return { value };
}

const encoder = new TextEncoder();
const headBuffer = new Uint8Array(TOOL_OUTPUT_LIMIT_BYTES);

/** The longest start of `text` whose UTF-8 fits the bound, ending at a whole character. */
function head(text: string): string {
	// `encodeInto` writes whole characters only and says how many UTF-16 units it read.
	const { read } = encoder.encodeInto(text, headBuffer);
	return text.slice(0, read);
}

/** The UTF-8 bytes of `value`'s JSON: a unit's size, as a window counts it. */
export function jsonBytes(value: unknown): number {
	return utf8Bytes(JSON.stringify(value));
}

/** UTF-8 bytes of `text`, as `TextEncoder` writes it: a lone surrogate is three bytes. */
export function utf8Bytes(text: string): number {
	return utf8Prefix(text, Number.POSITIVE_INFINITY).size;
}

/**
 * The shortest start of `text` holding at least `bytes` bytes of UTF-8, or all of it, as its
 * length in UTF-16 units and in bytes; it never ends inside a character.
 */
export function utf8Prefix(text: string, bytes: number): { units: number; size: number } {
	let size = 0;
	let units = 0;
	while (size < bytes && units < text.length) {
		const unit = text.charCodeAt(units);
		units += 1;
		if (unit < 0x80) size += 1;
		else if (unit < 0x800) size += 2;
		else if (unit >= 0xd800 && unit <= 0xdbff && isLowSurrogate(text.charCodeAt(units))) {
			size += 4;
			units += 1;
		} else size += 3;
	}
	return { units, size };
}

function isLowSurrogate(unit: number): boolean {
	return unit >= 0xdc00 && unit <= 0xdfff;
}
