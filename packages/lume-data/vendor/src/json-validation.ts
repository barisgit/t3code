import { isJsonValue, type Json, jsonEqual } from "./json";
import { type JsonSchema, type Schema, type SchemaResult, toJsonSchema } from "./schema";

/** The portable shape and whether checking it alone can admit a value. */
export interface JsonValidationData {
	readonly json: JsonSchema;
	readonly optional: boolean;
	readonly refined: boolean;
}

/** Data schemas are self-contained; other libraries require their validator unless known portable. */
export function jsonValidationData(schema: Schema<unknown>): JsonValidationData {
	const vendor = schema["~standard"].vendor;
	const zod = vendor === "zod" ? record(record(schema)?._zod) : undefined;
	const refined = zod ? refinements(schema) : vendor !== "@repo/data";
	return { json: toJsonSchema(schema), optional: zod?.optin === "optional", refined };
}

/** Runs the original validator on a private copy and refuses outputs that change the value. */
export function validateUnchanged(
	validate: Schema<unknown>["~standard"]["validate"],
	input: unknown,
): SchemaResult<Json | undefined> | Promise<SchemaResult<Json | undefined>> {
	if (input !== undefined && !isJsonValue(input)) return invalid("the value is not JSON data.");
	const unchanged = (result: SchemaResult<unknown>): SchemaResult<Json | undefined> => {
		if (result.issues) return result;
		if (
			result.value === input ||
			(input !== undefined && isJsonValue(result.value) && jsonEqual(input, result.value))
		)
			return { value: input };
		return invalid("the schema changed the value it validated");
	};
	const result = validate(structuredClone(input));
	return result instanceof Promise ? result.then(unchanged) : unchanged(result);
}

function invalid(message: string): SchemaResult<never> {
	return { issues: [{ message }] };
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: undefined;
}

/** Zod 4's definition graph exposes the checks that its Standard JSON Schema omits. */
function refinements(schema: Schema<unknown>): boolean {
	const seen = new Set<object>();
	const pending: unknown[] = [schema];
	let refined = false;
	while (pending.length > 0) {
		const node = record(pending.pop());
		if (!node || seen.has(node)) continue;
		seen.add(node);
		const zod = record(node._zod);
		const def = record(zod?.def);
		if (!def) {
			pending.push(...Object.values(node));
			continue;
		}
		let changes = def.type;
		if (def.check === "overwrite") changes = "overwrite";
		if (def.coerce) changes = "coercion";
		if (
			typeof changes === "string" &&
			["transform", "default", "prefault", "catch", "coercion", "overwrite"].includes(changes)
		)
			throw new Error(`contract schemas cannot use ${changes}`);
		refined ||= def.type === "custom" || def.check === "custom";
		if (def.type === "lazy") pending.push(zod?.innerType);
		pending.push(def);
	}
	return refined;
}
