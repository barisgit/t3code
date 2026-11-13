import type { AppEvent, UnknownAppEvent } from "../catalogs/app-events";
import { isJsonValue } from "../primitives/json";
import type { ProtocolMessage } from "../primitives/messages";
import {
	type JsonProtocolValue,
	jsonProtocolValue,
	type UnavailableValue,
} from "../primitives/values";
import type { SessionEvent, UnknownSessionEvent } from "../session/events";
import { compileDefinitions } from "./event-schema-matcher";
import { EVENT_SCHEMA_DEFINITIONS } from "./event-validation.generated";

/** A JSON value kind a schema `type` names. */
export type ValidationType = "null" | "boolean" | "number" | "string" | "array" | "object";

/**
 * The part of draft-07 JSON Schema the event DTOs generate, and all `scripts/event-projections.ts`
 * emits: generation fails on any other keyword, so the compiled matchers never ignore one silently.
 * A `$ref` names a sibling in the same definitions table and stands alone, as draft-07 requires.
 */
export interface ValidationSchema {
	readonly $ref?: string;
	readonly type?: ValidationType | readonly ValidationType[];
	readonly const?: string | number | boolean;
	readonly enum?: readonly (string | number)[];
	readonly anyOf?: readonly ValidationSchema[];
	readonly properties?: Readonly<Record<string, ValidationSchema>>;
	readonly required?: readonly string[];
	readonly additionalProperties?: ValidationSchema;
	readonly items?: ValidationSchema;
	/** The most characters, not UTF-16 units, a string holds. */
	readonly maxLength?: number;
}

/**
 * The definitions the event unions and the tagged unknown events reach, keyed as in the published
 * schemas' `definitions`.
 */
export type EventSchemaDefinitions = Readonly<Record<string, ValidationSchema>> & {
	readonly SessionEvent: ValidationSchema;
	readonly UnknownSessionEvent: ValidationSchema;
	readonly AppEvent: ValidationSchema;
	readonly UnknownAppEvent: ValidationSchema;
	readonly ProtocolMessage: ValidationSchema;
};

let matchers: ReturnType<typeof compileDefinitions<EventSchemaDefinitions>> | undefined;

/** A client can negotiate and draw before observing events; compile only when validation needs it. */
function eventMatchers() {
	matchers ??= compileDefinitions(EVENT_SCHEMA_DEFINITIONS);
	return matchers;
}

/**
 * Whether a decoded value is a whole known session event: its name and every nested field match
 * the published schema. Fields the schema does not name are allowed (they are newer additions).
 * A field holding `undefined` is absent, as after JSON encoding. A value that is not plain JSON data
 * (a cycle, a class instance, a non-finite number, an array hole, a getter, a non-enumerable or
 * symbol-keyed property) is never an event. Nesting depth is bounded by memory, not by the call
 * stack.
 */
export function isSessionEvent(value: unknown): value is SessionEvent {
	return isJsonValue(value) && eventMatchers().SessionEvent(value);
}

/** Whether a decoded value is a whole known app event; the rules of `isSessionEvent` apply. */
export function isAppEvent(value: unknown): value is AppEvent {
	return isJsonValue(value) && eventMatchers().AppEvent(value);
}

/**
 * Whether a decoded value is a whole protocol message (a known role and well-formed content), the
 * shape `session.send` carries. The rules of `isSessionEvent` apply.
 */
export function isProtocolMessage(value: unknown): value is ProtocolMessage {
	return isJsonValue(value) && eventMatchers().ProtocolMessage(value);
}

/** Whether a decoded value is a whole tagged unknown session event; the rules of `isSessionEvent` apply. */
export function isUnknownSessionEvent(value: unknown): value is UnknownSessionEvent {
	return isJsonValue(value) && eventMatchers().UnknownSessionEvent(value);
}

/** Whether a decoded value is a whole tagged unknown app event; the rules of `isSessionEvent` apply. */
export function isUnknownAppEvent(value: unknown): value is UnknownAppEvent {
	return isJsonValue(value) && eventMatchers().UnknownAppEvent(value);
}

/**
 * The tagged unknown event that stands in for a decoded event failing validation. `originalType` is
 * the name JSON encoding would carry: an own enumerable string data field, read from its descriptor
 * so no getter runs, and the empty string otherwise. The payload is the raw event, or the
 * unavailable marker when JSON cannot represent it.
 */
export function taggedUnknownEvent(raw: object): {
	readonly type: "unknown";
	readonly originalType: string;
	readonly payload: JsonProtocolValue | UnavailableValue;
} {
	const name = Object.getOwnPropertyDescriptor(raw, "type");
	const originalType =
		name?.enumerable === true && typeof name.value === "string" ? name.value : "";
	return { type: "unknown", originalType, payload: jsonProtocolValue(raw) };
}
