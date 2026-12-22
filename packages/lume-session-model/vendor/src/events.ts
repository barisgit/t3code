// What a stream's reader passes and what bounds it: a Session events reader's options, and how a
// live stream bounds what its reader has not read yet. A producer that cannot wait for one
// reader (a broadcast, a write that returns at once, a socket read eagerly) holds a bounded queue
// per reader and, past it, ends that reader's stream with lag after what it accepted, as Tokio's
// broadcast channel reports `Lagged`.
import { retainedJsonBytes } from "@repo/data";
import { type EventsOptions, type SessionEventType, sessionEventTypes } from "./session";

/** The members of `EventsOptions` a wire client can send; `signal` is its own `cancel`. */
const OPTION_FIELDS: ReadonlySet<string> = new Set(["after", "types", "live", "signal"]);

/** Whether `options` is a plain options object: `undefined`, `null`, scalars and arrays are not. */
export function isEventsOptions(options: unknown): options is EventsOptions {
	return typeof options === "object" && options !== null && !Array.isArray(options);
}

/**
 * `options` with the filter read out of it, or a `TypeError` naming what is wrong: a field
 * `EventsOptions` does not have, a `types` that is no list of event types, a `live` that is no
 * boolean. Every `Session` checks its `events` options with it, so in process and over the wire
 * refuse alike, and an option a reader does not know is refused rather than ignored.
 */
export function checkedEvents(options: unknown): {
	readonly types: ReadonlySet<SessionEventType> | undefined;
	readonly live: boolean;
} {
	if (options === undefined) return { types: undefined, live: true };
	if (!isEventsOptions(options))
		throw new TypeError("Events' options are an object of after, types and live.");
	const fields = options as Readonly<Record<string, unknown>>;
	for (const field of Object.keys(fields))
		if (!OPTION_FIELDS.has(field)) throw new TypeError(`${field} is no option of events.`);
	const { types, live = true } = fields;
	if (typeof live !== "boolean") throw new TypeError("Events' live is true or false.");
	if (types === undefined) return { types: undefined, live };
	if (!Array.isArray(types) || !types.every(isEventType))
		throw new TypeError(
			`Events' types are a list of ${Object.keys(sessionEventTypes).join(", ")}.`,
		);
	return { types: new Set(types), live };
}

function isEventType(type: unknown): type is SessionEventType {
	return typeof type === "string" && Object.hasOwn(sessionEventTypes, type);
}

/**
 * A reader fell behind a bounded stream, which ended after what it had accepted. Resume a Session
 * stream after the last recorded cursor you consumed; action output and operation streams have no
 * replay, so read the action's result or call again.
 */
export class LaggedError extends Error {
	constructor(message = "The stream exceeded its unread limit.") {
		super(message);
		this.name = "LaggedError";
	}
}

/** How much one reader's queue holds: items, and their estimated retained size in bytes. */
export interface UnreadLimits {
	readonly items: number;
	readonly bytes: number;
}

/**
 * Items handed to one reader and not read yet, bounded by `limits`. The first item of an empty
 * queue is always taken, so one larger than the byte bound still passes; a value with no size
 * is refused, so it cannot bypass the bound. Once `push` refuses, the producer stops and the stream
 * ends with lag after the items held.
 */
export class UnreadQueue<T> {
	readonly #limits: UnreadLimits;
	readonly #size: (item: T) => number;
	readonly #items: { readonly item: T; readonly size: number }[] = [];
	#bytes = 0;

	/** `size` estimates an item's retained bytes, plain data's by default; infinite is refused. */
	constructor(limits: UnreadLimits, size: (item: T) => number = plainSize) {
		this.#limits = limits;
		this.#size = size;
	}

	get length(): number {
		return this.#items.length;
	}

	/** Holds `item`, or refuses it when it would pass the limits. */
	push(item: T): boolean {
		if (this.#items.length >= this.#limits.items) return false;
		const size = this.#size(item);
		if (!Number.isFinite(size)) return false;
		if (this.#items.length > 0 && this.#bytes + size > this.#limits.bytes) return false;
		this.#items.push({ item, size });
		this.#bytes += size;
		return true;
	}

	shift(): T | undefined {
		const next = this.#items.shift();
		if (next === undefined) return undefined;
		this.#bytes -= next.size;
		return next.item;
	}

	clear(): void {
		this.#items.length = 0;
		this.#bytes = 0;
	}
}

function plainSize(item: unknown): number {
	return retainedJsonBytes(item, Number.POSITIVE_INFINITY);
}
