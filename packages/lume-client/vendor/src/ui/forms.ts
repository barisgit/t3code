import type { FormField, JsonObject } from "@repo/uir";

/** Published null, false and zero are values; an absent field is not an invented empty answer. */
export function initialFormValues(fields: readonly FormField[]): JsonObject {
	return Object.fromEntries(
		fields.flatMap((field) => {
			const value = field.value === undefined ? field.default : field.value;
			return value === undefined ? [] : [[field.id, value]];
		}),
	);
}

/** Preserve edits across publications unless a field explicitly requests reset; drop retired fields. */
export function reconcileFormValues(fields: readonly FormField[], current: JsonObject): JsonObject {
	const initial = initialFormValues(fields);
	return Object.fromEntries(
		fields.flatMap((field) => {
			const source = field.reset === true || !Object.hasOwn(current, field.id) ? initial : current;
			const value = Object.hasOwn(source, field.id) ? source[field.id] : undefined;
			return value === undefined ? [] : [[field.id, value]];
		}),
	);
}

/** Optional empty text/select values are absent; numbers keep the wire's empty-string sentinel. */
export function formAnswer(fields: readonly FormField[], values: JsonObject): JsonObject {
	return Object.fromEntries(
		fields.flatMap((field) => {
			const value = Object.hasOwn(values, field.id) ? values[field.id] : undefined;
			if (value === undefined || (value === "" && field.input !== "number")) return [];
			return [[field.id, value]];
		}),
	);
}
