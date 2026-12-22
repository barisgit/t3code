import { dataSchema, type Json, type JsonSchema, toJsonSchema } from "@repo/data";
import { z } from "zod";

const names = z.array(z.string()).readonly();
const mode = z.enum(["primary", "subagent", "all"]);

/**
 * A role: an optional item of the host's `roles` point, plain data with no code, carrying
 * what today's role file carries (opencode's agent entry is the model). These are its base fields:
 * a field another contract adds is a key of the item beside them, which a host checks by that
 * contract's schema. This schema alone refuses any other key; a host keeps and reports one.
 */
export const roleSchema = z
	.strictObject({
		id: z.string().min(1),
		name: z.string().min(1),
		description: z.string().exactOptional(),
		/** Model references, head first, each with an optional level: the rest are its fallbacks. */
		model: names.exactOptional(),
		system: z.string().exactOptional(),
		/** The offered tools it selects, by name; all of them when absent. */
		tools: names.exactOptional(),
		/** Skills by name, read by the extension that loads skills. */
		skills: names.exactOptional(),
		/** `primary`: a person may start it; `subagent`: only another Session; `all` (default): both. */
		mode: mode.exactOptional(),
		/** Left out of the list a client shows. */
		hidden: z.boolean().exactOptional(),
		color: z.string().exactOptional(),
	})
	.readonly();
export type Role = z.infer<typeof roleSchema>;

/**
 * An object of base fields `shape` whose every other own key, a field another contract adds, is
 * checked by `field` and kept as an own key. Zod's `catchall` skips a key named `__proto__`, which
 * `JSON.parse` and YAML give as an own key, so the base fields and the other keys are checked
 * apart. It has no JSON Schema form.
 */
export function withAddedFields<S extends z.ZodRawShape, F extends z.ZodType>(shape: S, field: F) {
	const base = z.object(shape);
	type Input = z.input<typeof base> & { readonly [key: string]: z.input<F> };
	type Output = z.output<typeof base> & { readonly [key: string]: z.output<F> };
	return z.custom<Input>().transform((given, ctx): Output => {
		const input: unknown = given;
		let refused = false;
		const refuse = (issues: readonly z.core.$ZodIssue[], at: readonly PropertyKey[]) => {
			refused = true;
			for (const { message, path } of issues)
				ctx.issues.push({ code: "custom", message, path: [...at, ...path], input });
		};
		const parsed = base.safeParse(input);
		if (!parsed.success) refuse(parsed.error.issues, []);
		if (typeof input !== "object" || input === null) return z.NEVER;
		const out: { [key: string]: unknown } = { ...parsed.data };
		for (const [key, value] of Object.entries(input)) {
			if (Object.hasOwn(shape, key)) continue;
			const checked = field.safeParse(value);
			if (!checked.success) refuse(checked.error.issues, [key]);
			else
				Object.defineProperty(out, key, {
					value: checked.data,
					enumerable: true,
					writable: true,
					configurable: true,
				});
		}
		return refused ? z.NEVER : (out as Output);
	});
}

/**
 * What a preset changes in one role: never its identity, system text or visibility. Any other key
 * is a field another contract adds to roles, which a host checks when the role is started.
 */
export type PresetRole = Readonly<Partial<Omit<Role, "id" | "name" | "system" | "hidden">>> & {
	readonly [key: string]: Json;
};

/**
 * A preset: a named selection over the host's roles, as today's `presets` setting. `root` is the
 * role a Session starts in without an agent; `include` says whether roles it does not list stay
 * startable; `settings` holds partial values by owner id, the settings layer of a Session running
 * it, checked by each owner's schema when the Session reads it. What else a preset selects is open,
 * so the shape holds only what is decided.
 */
export type Preset = {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly root?: string;
	readonly include?: "all" | "listed";
	readonly roles?: Readonly<Record<string, PresetRole>>;
	readonly settings?: Readonly<Record<string, Readonly<Record<string, Json>>>>;
};

const roleOverride = roleSchema.unwrap().omit({ id: true, name: true, system: true, hidden: true });
const roleProperties = toJsonSchema(roleOverride).properties as JsonSchema;

/** A preset validates its own keys as data, including an added role key named `__proto__`. */
export const presetSchema = dataSchema<Preset>({
	type: "object",
	properties: {
		id: { type: "string", minLength: 1 },
		name: { type: "string", minLength: 1 },
		description: { type: "string" },
		root: { type: "string" },
		include: { enum: ["all", "listed"] },
		roles: {
			type: "object",
			additionalProperties: {
				type: "object",
				properties: { ...roleProperties, id: false, name: false, system: false, hidden: false },
			},
		},
		settings: {
			type: "object",
			propertyNames: { minLength: 1 },
			additionalProperties: { type: "object" },
		},
	},
	required: ["id", "name"],
	additionalProperties: false,
});

/**
 * What a host start names: an agent harness or a role, a preset whose selection the roles take,
 * or both; with a preset and no agent, the preset's root.
 */
export type HostName =
	| { readonly agent: string; readonly preset?: string }
	| { readonly agent?: string; readonly preset: string };
