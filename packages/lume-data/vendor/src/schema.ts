import { dereference, type Schema as SchemaNode, Validator } from "@cfworker/json-schema";
import { isJsonValue, type Json, type JsonObject, thrownReason } from "./json";
import { schemaInput } from "./schema-input";

/** JSON Schema as data (draft 2020-12). Stored with a wait; validated without user code. */
export type JsonSchema = { readonly [keyword: string]: Json };

/** A validation failure; data-built first-error schemas also identify its keyword and location. */
export interface SchemaIssue {
	readonly message: string;
	readonly detail?: { readonly reason: string; readonly path: string };
}

/** Aggregate diagnostics are the default; firstError requests short-circuiting and one issue. */
export interface SchemaOptions {
	readonly firstError?: boolean;
}

export type SchemaResult<T> =
	| { readonly value: T; readonly issues?: undefined }
	| { readonly issues: ReadonlyArray<SchemaIssue> };

/** A Standard Schema with validated output `O` and caller input `I`; `toJsonSchema` gives its data form. */
export interface Schema<O, I = unknown> {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (value: unknown) => SchemaResult<O> | Promise<SchemaResult<O>>;
		readonly types?: { readonly input: I; readonly output: O } | undefined;
	};
}

/**
 * The Standard JSON Schema member a schema library may carry beside `validate`
 * (standardschema.dev, "JSON Schema"): Zod 4 does, and so does every schema made here.
 */
interface JsonSchemaConverter {
	readonly output: (options: { readonly target: "draft-2020-12" }) => Record<string, unknown>;
}

const DRAFT = "draft-2020-12";
const VENDOR = "@repo/data";

/**
 * The data form of a schema, through the Standard JSON Schema member its library carries. Throws
 * for a schema with no JSON form: a library without the member, or a schema the library cannot
 * convert (a Zod transform). A check the library leaves out of its JSON form (a Zod `refine`) is
 * not seen here. Use the declaring validator when the JSON form does not cover admission.
 */
export function toJsonSchema<T>(schema: Schema<T>): JsonSchema {
	const converter = jsonSchemaConverter(schema);
	if (converter === undefined)
		throw new TypeError(`A ${schema["~standard"].vendor} schema has no JSON Schema form.`);

	// The encoding's copy: a library may attach members of its own (Zod adds a hidden
	// `~standard`), and what is stored is what JSON keeps.
	const json: unknown = JSON.parse(JSON.stringify(converter.output({ target: DRAFT })));
	if (typeof json !== "object" || json === null || Array.isArray(json))
		throw new TypeError(
			`A ${schema["~standard"].vendor} schema gave a JSON Schema that is not an object.`,
		);
	return json as JsonSchema;
}

/**
 * A schema built from data: what the kernel validates with after a restart or across a native
 * seam. Its value is `Json`: data cannot prove a TypeScript type, so none is promised. Refuses a
 * value that is not plain JSON before accepting it (before schema checking in aggregate mode); a schema it cannot use (an unresolved
 * `$ref`, two parts with one `$id`) refuses every value with the reason as its issue; `schemaProblem`
 * tells it beforehand.
 */
export function fromJsonSchema(schema: JsonSchema, options?: SchemaOptions): Schema<Json, Json> {
	return dataSchema<Json>(schema, options);
}

/**
 * Why `schema` cannot validate anything, or `undefined`: a pattern that does not compile, a `$ref`
 * to nothing, two parts with one `$id`. For whoever keeps a schema whose values come later. Whether
 * a pattern is slow is not asked.
 */
export function schemaProblem(schema: JsonSchema): string | undefined {
	try {
		const parts = dereference(structuredClone(schema) as SchemaNode);
		for (const part of Object.values(parts)) {
			if (typeof part !== "object") continue;
			for (const pattern of [part.pattern, ...Object.keys(part.patternProperties ?? {})])
				if (pattern !== undefined) new RegExp(pattern, "u");
			for (const ref of [part.__absolute_ref__, part.__absolute_recursive_ref__])
				if (ref !== undefined && parts[ref] === undefined)
					return `Its $ref ${JSON.stringify(part.$ref ?? part.$recursiveRef)} names no part of it.`;
		}
		return undefined;
	} catch (error) {
		return error instanceof SyntaxError
			? `It has a pattern that does not compile: ${error.message}`
			: thrownReason(error);
	}
}

/** An object's JSON Schema with exactly these fields, the `required` ones always present. */
export function fields(properties: JsonObject, required: readonly string[]): JsonObject {
	return { type: "object", properties, required: [...required], additionalProperties: false };
}

/**
 * {@link fromJsonSchema} with the type its author states: for a schema written as a literal
 * beside the type it mirrors. A type from data is the author's claim, checked by nothing; use it
 * only where one module owns both the schema and the type.
 */
export function dataSchema<T>(
	schema: JsonSchema,
	{ firstError = false }: SchemaOptions = {},
): Schema<T, T> {
	// One snapshot is what this schema validates and exports, whatever the caller does to its
	// object later. The validator annotates the schema it is given in place, so it gets a copy of
	// its own: the snapshot stays plain JSON, and a frozen schema is accepted.
	const snapshot = structuredClone(schema);
	let made: Validator | undefined;
	const validator = () => {
		made ??= new Validator(
			structuredClone(snapshot) as Record<string, unknown>,
			"2020-12",
			firstError,
		);
		return made;
	};

	// Data schemas transform nothing: tool inputs and validated outputs share the same form.
	const jsonSchema = {
		input: () => structuredClone(snapshot),
		output: () => structuredClone(snapshot),
	};
	return {
		"~standard": {
			version: 1,
			vendor: VENDOR,
			validate(value) {
				const notJson = (): SchemaResult<T> => ({
					issues: [
						{
							message: "The value is not plain JSON.",
							...(firstError ? { detail: { reason: "invalid-json", path: "#" } } : {}),
						},
					],
				});
				try {
					if (!firstError && !isJsonValue(value)) return notJson();
					// A rejecting schema need only inspect its first failing path. Success still
					// requires the original value's full JSON check; the lazy view proves no type.
					const input = firstError ? schemaInput(value) : ownProperties(value as Json);
					const result = validator().validate(input);
					if (result.valid) {
						if (firstError && !isJsonValue(value)) return notJson();
						return { value: value as T };
					}
					// Composite keywords prepend wrapper errors and may try another branch. Keep the
					// first deepest failure, not a later wrapper (for example an optional not:{}).
					const first = !firstError
						? undefined
						: result.errors.reduce<(typeof result.errors)[number] | undefined>(
								(found, error) =>
									found === undefined ||
									error.instanceLocation.split("/").length >
										found.instanceLocation.split("/").length ||
									(error.instanceLocation === found.instanceLocation && found.keyword === "$ref")
										? error
										: found,
								undefined,
							);
					const errors = firstError && first !== undefined ? [first] : result.errors;
					return {
						issues: errors.map((error) => ({
							message: `${error.instanceLocation}: ${error.error}`,
							...(firstError
								? { detail: { reason: error.keyword, path: error.instanceLocation.slice(0, 256) } }
								: {}),
						})),
					};
				} catch (error) {
					// A schema it cannot use is a schema issue, never a validation throw.
					return {
						issues: [
							{
								message: thrownReason(error),
								...(firstError ? { detail: { reason: "schema", path: "#" } } : {}),
							},
						],
					};
				}
			},
			jsonSchema,
		} as Schema<T, T>["~standard"],
	};
}

/**
 * `value` with every object rebuilt without a prototype. The validator tests membership with `in`,
 * which would find `constructor` or `toString` on a plain object; JSON has only own properties,
 * and a field holding `undefined` is left out.
 * Built on an explicit stack, as `isJsonValue` walks: JSON may nest deeper than recursion allows.
 */
function ownProperties(value: Json): Json {
	const pending: { readonly source: object; readonly copy: Json[] | Record<string, Json> }[] = [];
	const copyOf = (source: Json): Json => {
		if (typeof source !== "object" || source === null) return source;

		const copy: Json[] | Record<string, Json> = Array.isArray(source)
			? []
			: (Object.create(null) as Record<string, Json>);
		pending.push({ source, copy });
		return copy;
	};

	const root = copyOf(value);
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { source, copy } = next;
		if (Array.isArray(copy)) for (const item of source as readonly Json[]) copy.push(copyOf(item));
		// A field holding `undefined` is absent, as `isJsonValue` and JSON encoding read it.
		else
			for (const [key, field] of Object.entries(source as JsonObject))
				if (field !== undefined) copy[key] = copyOf(field);
	}
	return root;
}

function jsonSchemaConverter(schema: Schema<unknown>): JsonSchemaConverter | undefined {
	const member: unknown = (schema["~standard"] as { readonly jsonSchema?: unknown }).jsonSchema;
	if (typeof member !== "object" || member === null) return undefined;

	const output: unknown = (member as { readonly output?: unknown }).output;
	return typeof output === "function" ? (member as JsonSchemaConverter) : undefined;
}
