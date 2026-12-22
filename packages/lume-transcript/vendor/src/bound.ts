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
	// Measured each time: the value is the caller's, which may change it between two calls.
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

/**
 * A part's size, how many fields its JSON writes, and the sizes of its large fields measured on
 * their own, so a part that replaces it without one does not serialize the field again.
 */
interface Measured {
	readonly bytes: number;
	readonly fields: number;
	readonly large?: ReadonlyMap<string, number>;
}

/** A field at least this large keeps its measured size with its part. */
const LARGE_FIELD_BYTES = 256;

const parts = new WeakMap<object, Measured>();

/**
 * `jsonBytes` of a transcript part, kept by the part's identity. A part is never changed in place:
 * the fold changes one by replacing it, and the views it gives hold its parts as made. Given the
 * part `previous` it replaces, a part measures only the fields it does not share with it, so a
 * part replaced with a new status does not serialize its input again. Only parts are kept: a value
 * a caller gives the fold or `boundOutput` is measured each time.
 */
export function partBytes(part: object, previous?: object): number {
	let size = parts.get(part);
	if (size === undefined) {
		const before = previous === undefined ? undefined : parts.get(previous);
		size =
			before !== undefined && previous !== undefined && plain(part) && plain(previous)
				? replaced(previous, before, part)
				: whole(part);
		parts.set(part, size);
	}
	return size.bytes;
}

/** An object `JSON.stringify` writes field by field: no array, class instance or `toJSON`. */
function plain(value: object): value is Readonly<Record<string, unknown>> {
	return Object.getPrototypeOf(value) === Object.prototype && !("toJSON" in value);
}

function whole(part: object): Measured {
	const bytes = jsonBytes(part);
	if (!plain(part)) return { bytes, fields: 0 };
	let fields = 0;
	for (const [key, value] of Object.entries(part)) if (written(key, value)) fields += 1;
	return { bytes, fields };
}

/** Whether `JSON.stringify` writes an object's field `key` holding `value`. */
function written(key: string, value: unknown): boolean {
	if (value === undefined || typeof value === "function" || typeof value === "symbol") return false;
	// Only a `toJSON` can leave out a field holding data; it alone is serialized to tell.
	if (typeof value === "object" && value !== null && "toJSON" in value)
		return fieldBytes(key, value) !== undefined;
	return true;
}

/** `previous`'s size with each field `part` does not share with it measured again. */
function replaced(
	previous: Readonly<Record<string, unknown>>,
	before: Measured,
	part: Readonly<Record<string, unknown>>,
): Measured {
	let fields = before.fields;
	let content = before.bytes - 2 - Math.max(fields - 1, 0);
	const large = new Map<string, number>();
	for (const key of new Set([...Object.keys(previous), ...Object.keys(part)])) {
		const old = Object.hasOwn(previous, key) ? previous[key] : undefined;
		const now = Object.hasOwn(part, key) ? part[key] : undefined;
		const known = before.large?.get(key);
		if (old === now) {
			if (known !== undefined) large.set(key, known);
			continue;
		}
		const was = known ?? fieldBytes(key, old);
		const is = fieldBytes(key, now);
		if (is !== undefined && is >= LARGE_FIELD_BYTES) large.set(key, is);
		content += (is ?? 0) - (was ?? 0);
		fields += (is === undefined ? 0 : 1) - (was === undefined ? 0 : 1);
	}
	const bytes = 2 + content + Math.max(fields - 1, 0);
	return large.size === 0 ? { bytes, fields } : { bytes, fields, large };
}

/**
 * The bytes of `"key":value` as `JSON.stringify` writes the field in an object, a `toJSON` given
 * its key; none when it leaves the field out.
 */
function fieldBytes(key: string, value: unknown): number | undefined {
	if (value === undefined || typeof value === "function" || typeof value === "symbol") return;
	const text = JSON.stringify({ [key]: value });
	return text.length === 2 ? undefined : utf8Bytes(text) - 2;
}

const NOT_ASCII = /[^\0-\x7f]/;

/** UTF-8 bytes of `text`, as `TextEncoder` writes it: a lone surrogate is three bytes. */
export function utf8Bytes(text: string): number {
	// ASCII, which most JSON is, is a byte per unit: one native scan, not a loop over its units.
	if (!NOT_ASCII.test(text)) return text.length;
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
