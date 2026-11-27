import { type EventsOptions, type SessionEventType, sessionEventTypes } from "./session";

/** The members of `EventsOptions` a wire client can send; `signal` is its own `cancel`. */
const OPTION_FIELDS: ReadonlySet<string> = new Set(["after", "types", "live", "signal"]);

/** The reader lagged. Resume a Session stream after the last recorded cursor you consumed. */
export class SessionLaggedError extends Error {
	constructor(message = "The Session stream exceeded its unread event limit.") {
		super(message);
		this.name = "SessionLaggedError";
	}
}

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
