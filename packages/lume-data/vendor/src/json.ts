export type JsonPrimitive = null | boolean | number | string;
export type JsonObject = { readonly [key: string]: Json };
export type Json = JsonPrimitive | readonly Json[] | JsonObject;

/**
 * Whether `value` is plain JSON data that its JSON encoding reproduces as read: null, booleans,
 * strings, finite numbers, and arrays and plain objects of those, without cycles. Every array and
 * object property must be an own enumerable data property with a string key, and an array holds
 * exactly its indices, so no hole, getter, hidden field, symbol (such as a custom iterator) or
 * `toJSON` hook can make a reader see something else than a peer receives. An object field
 * holding `undefined` is absent, as JSON encoding drops it.
 */
export function isJsonValue(value: unknown): value is Json {
	return inspectJson(value);
}

/** Estimates storage for plain JSON data without encoding it; non-data and over-budget values are infinite. */
export function retainedJsonBytes(value: unknown, limit: number): number {
	const budget = { limit, bytes: 0 };
	return inspectJson(value, budget) ? budget.bytes : Infinity;
}

interface Budget {
	readonly limit: number;
	bytes: number;
}

function charge(
	budget: Budget | undefined,
	value: unknown,
	key?: string | symbol | number,
): boolean {
	if (budget === undefined) return true;
	// Include a slot for the value and two bytes per code unit; this is a resource estimate,
	// not JSON wire size or a runtime's object layout.
	budget.bytes +=
		16 +
		(typeof value === "string" ? value.length * 2 : 0) +
		(typeof key === "string" ? key.length * 2 : 0);
	return budget.bytes <= budget.limit;
}

function inspectJson(value: unknown, budget?: Budget): boolean {
	if (!charge(budget, value)) return false;
	if (isJsonPrimitive(value)) return true;

	// A depth-first walk on an explicit stack: decoded JSON can nest deeper than the call stack
	// allows recursion to follow. `path` holds the containers being visited, so a container met
	// again inside itself is a cycle, while one shared by two siblings is not.
	const walk: Walk = { path: new Set(), open: [] };
	if (!enter(walk, value, budget)) return false;

	for (let top = walk.open.at(-1); top !== undefined; top = walk.open.at(-1)) {
		const { container, keys } = top;
		if (top.next === top.size) {
			walk.path.delete(container);
			walk.open.pop();
			continue;
		}

		// An array is walked by index, so no key string is made per element.
		// `top.next` is below the size checked above, so the key exists.
		const key = keys === undefined ? top.next : (keys[top.next] as string | symbol);
		top.next += 1;
		const child = dataValue(container, key);
		if (child === NOT_DATA || !charge(budget, child, key)) return false;

		// An object field holding `undefined` is absent, as JSON encoding drops it; an array
		// element of `undefined` encodes as `null`, which is not what a reader holding it sees.
		if (child === undefined && keys !== undefined) continue;
		if (!isJsonPrimitive(child) && !enter(walk, child, budget)) return false;
	}
	return true;
}

/** The containers a walk is inside, innermost last, and those it has entered on this path. */
interface Walk {
	readonly path: Set<object>;
	readonly open: {
		readonly container: object;
		/** The keys of an object; undefined for an array, whose indices are walked in order. */
		readonly keys: readonly (string | symbol)[] | undefined;
		/** How many properties to walk, fixed on entry so a changing `length` cannot skip any. */
		readonly size: number;
		next: number;
	}[];
}

function isJsonPrimitive(value: unknown): boolean {
	return (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "string" ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

const NOT_DATA = Symbol("not a data property");

/**
 * The value of an own enumerable data property with a string key, or {@link NOT_DATA}. It reads a
 * descriptor, not the property: a getter is never invoked, so it can neither throw nor answer twice.
 */
function dataValue(container: object, key: string | symbol | number): unknown {
	if (typeof key === "symbol") return NOT_DATA;

	const descriptor = Object.getOwnPropertyDescriptor(container, key);
	return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value")
		? descriptor.value
		: NOT_DATA;
}

/**
 * Opens `value` for the walk when it is a plain array or object that is not already open; false for
 * anything else a JSON encoding would change. An array holds exactly its indices (and `length`),
 * so no hole, named field or symbol; an object must be a plain one, whose keys are all strings.
 */
function enter(walk: Walk, value: unknown, budget?: Budget): boolean {
	if (typeof value !== "object" || value === null || walk.path.has(value)) return false;

	// A class instance such as a Date encodes as something else (or as `{}`), not as itself.
	const prototype: unknown = Object.getPrototypeOf(value);
	if (Array.isArray(value)) {
		// Every index below the length is checked as it is walked, so the extra key is `length`.
		const length = value.length;
		if (prototype !== Array.prototype) return false;
		if (budget !== undefined && length * 16 > budget.limit - budget.bytes) return false;
		if (Reflect.ownKeys(value).length !== length + 1) return false;
		walk.open.push({ container: value, keys: undefined, size: length, next: 0 });
	} else {
		if (prototype !== Object.prototype && prototype !== null) return false;
		const keys = Reflect.ownKeys(value);
		walk.open.push({ container: value, keys, size: keys.length, next: 0 });
	}
	walk.path.add(value);
	return true;
}

/** Compares plain JSON values by contents, regardless of object key order. */
export function jsonEqual(a: Json, b: Json): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	const at = (value: object, key: string) =>
		(value as { readonly [key: string]: Json })[key] as Json;
	return aKeys.every((key) => Object.hasOwn(b, key) && jsonEqual(at(a, key), at(b, key)));
}

/**
 * A parsed value in its stored form, or why it cannot be stored. `V` includes `undefined` for a
 * value that may be absent (see {@link optionalJsonOutput}).
 */
export type StoredJson<V extends Json | undefined = Json> =
	| { readonly ok: true; readonly value: V }
	| { readonly ok: false; readonly reason: string };

/**
 * A parser's `output` in the form persistence keeps it: the JSON round trip, which drops
 * `undefined` properties and turns `-0` into `0`. Refused when the output is not JSON, checked
 * before encoding, which would quietly turn `NaN` into `null`. Never throws.
 */
export function jsonOutput(output: unknown): StoredJson {
	const notJson = "the schema's output is not JSON";
	try {
		return isJsonValue(output)
			? { ok: true, value: jsonCopy(output) }
			: { ok: false, reason: notJson };
	} catch (error) {
		return { ok: false, reason: `${notJson}: ${thrownReason(error)}` };
	}
}

/**
 * {@link jsonOutput} for a value that may be absent, such as an object's optional field: an output
 * of `undefined` is stored as no value, which a read gives back as `undefined`.
 */
export function optionalJsonOutput(output: unknown): StoredJson<Json | undefined> {
	return output === undefined ? { ok: true, value: undefined } : jsonOutput(output);
}

/**
 * `data` as persistence admits it: parsed by `parse` (a result of {@link jsonOutput}, or of
 * {@link optionalJsonOutput} where it may be absent), and a fixed point of `parse`, so that reading
 * the stored JSON back gives the same value, an absent one read back as `undefined`. A schema with a
 * transform, or whose output depends on what JSON drops, is refused here and not on a later read.
 * `parse` must not throw. Shared by every writer of schema-checked JSON: extension state and Session
 * entries through the SDK, host-declared state through `@repo/storage`, and the fields a host's
 * points keep and its Sessions record.
 */
export function storedJson<V extends Json | undefined>(
	parse: (data: unknown) => StoredJson<V>,
	data: unknown,
): StoredJson<V> {
	const parsed = parse(data);
	if (!parsed.ok) return parsed;

	// Its own copy: whatever the schema does to its input cannot reach what is written.
	const output: Json | undefined = parsed.value;
	const reread = parse(output === undefined ? undefined : jsonCopy(output));
	const reason = "the schema's output does not re-parse to itself";
	if (!reread.ok) return { ok: false, reason: `${reason}: ${reread.reason}` };
	if (canonicalJson(reread.value) !== canonicalJson(parsed.value)) return { ok: false, reason };
	return parsed;
}

/** A thrown value's message; formatting it cannot throw in turn. */
export function thrownReason(error: unknown): string {
	try {
		return error instanceof Error ? error.message : String(error);
	} catch {
		return "an unprintable value";
	}
}

function jsonCopy(value: Json): Json {
	const copy: unknown = JSON.parse(JSON.stringify(value));
	return copy as Json;
}

/**
 * `value`'s JSON encoding with object keys sorted, so equal JSON compares equal as text; undefined
 * for an absent value.
 */
function canonicalJson(value: Json | undefined): string | undefined {
	return JSON.stringify(value, (_key, field: unknown) =>
		field !== null && typeof field === "object" && !Array.isArray(field)
			? Object.fromEntries(Object.entries(field).sort(([a], [b]) => (a < b ? -1 : 1)))
			: field,
	);
}
