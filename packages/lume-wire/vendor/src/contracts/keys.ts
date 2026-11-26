import type { JsonSchema, SchemaIssue } from "@repo/data";

type KeyPlan = {
	readonly keys: ReadonlySet<string> | undefined;
	readonly fields: ReadonlyMap<string, KeyPlan>;
	readonly items: readonly (KeyPlan | undefined)[];
	readonly maximum: number | undefined;
};

/**
 * Preflight closed objects on fixed request paths, from the same generated schema as validation.
 * Homogeneous arrays remain the validator's work: inspecting their first bad item must not
 * require pre-walking all items. This guard never reads an unexpected field's value.
 */
export function requestKeys(schema: JsonSchema): (value: unknown) => SchemaIssue | undefined {
	const definitions = schema.definitions as Readonly<Record<string, JsonSchema>>;
	const plan = planOf([schema], definitions);
	return (value) => check(plan, value, "#");
}

function variants(
	schemas: readonly JsonSchema[],
	definitions: Readonly<Record<string, JsonSchema>>,
): JsonSchema[] {
	return schemas.flatMap((schema) => {
		if (typeof schema.$ref === "string") {
			const name = decodeURIComponent(schema.$ref.slice("#/definitions/".length));
			const target = definitions[name];
			return target === undefined ? [] : variants([target], definitions);
		}
		if (Array.isArray(schema.anyOf)) return variants(schema.anyOf as JsonSchema[], definitions);
		if (Array.isArray(schema.oneOf)) return variants(schema.oneOf as JsonSchema[], definitions);
		return schema.not !== undefined ? [] : [schema];
	});
}

function planOf(
	schemas: readonly JsonSchema[],
	definitions: Readonly<Record<string, JsonSchema>>,
): KeyPlan | undefined {
	const parts = variants(schemas, definitions);
	const objects = parts.filter((part) => part.type === "object" || part.type === undefined);
	const closed = objects.length > 0 && objects.every((part) => part.additionalProperties === false);
	const fields = new Map<string, KeyPlan>();
	const keys = closed
		? new Set(objects.flatMap((part) => Object.keys(part.properties as JsonSchema)))
		: undefined;
	if (keys !== undefined)
		for (const key of keys) {
			const choices = objects.flatMap((part) => {
				const field = (part.properties as Readonly<Record<string, JsonSchema>>)[key];
				return field === undefined ? [] : [field];
			});
			const child = planOf(choices, definitions);
			if (child !== undefined) fields.set(key, child);
		}
	const arrays = parts.filter((part) => part.type === "array" || part.type === undefined);
	const maximum =
		arrays.length > 0 && arrays.every((part) => typeof part.maxItems === "number")
			? Math.max(...arrays.map((part) => part.maxItems as number))
			: undefined;
	const width = maximum ?? 0;
	const items = Array.from({ length: width }, (_, i) =>
		planOf(
			arrays.flatMap((part) => {
				const item: unknown = Array.isArray(part.prefixItems) ? part.prefixItems[i] : part.items;
				return typeof item === "object" && item !== null && !Array.isArray(item)
					? [item as JsonSchema]
					: [];
			}),
			definitions,
		),
	);
	return keys === undefined && maximum === undefined && items.every((item) => item === undefined)
		? undefined
		: { keys, fields, items, maximum };
}

function check(plan: KeyPlan | undefined, value: unknown, path: string): SchemaIssue | undefined {
	if (plan === undefined || typeof value !== "object" || value === null) return undefined;
	if (Array.isArray(value)) {
		if (plan.maximum !== undefined && value.length > plan.maximum)
			return {
				message: `At most ${plan.maximum} arguments are allowed.`,
				detail: { reason: "maxItems", path },
			};
		for (let i = 0; i < Math.min(value.length, plan.items.length); i += 1) {
			const child: unknown = Object.getOwnPropertyDescriptor(value, String(i))?.value;
			const invalid = check(plan.items[i], child, `${path}/${i}`);
			if (invalid !== undefined) return invalid;
		}
		return undefined;
	}
	if (plan.keys === undefined) return undefined;
	for (const key in value)
		if (Object.hasOwn(value, key) && !plan.keys.has(key)) {
			const shown = key.slice(0, 128);
			return {
				message: `Unknown field ${shown}.`,
				detail: {
					reason: "unknown-field",
					path: `${path}/${encodeURI(shown.toWellFormed().replaceAll("~", "~0").replaceAll("/", "~1"))}`.slice(
						0,
						256,
					),
				},
			};
		}
	for (const [key, childPlan] of plan.fields) {
		const child: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
		const invalid = check(childPlan, child, `${path}/${key}`);
		if (invalid !== undefined) return invalid;
	}
	return undefined;
}
