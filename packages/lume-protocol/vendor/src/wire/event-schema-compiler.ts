import type { ValidationSchema, ValidationType } from "./event-validation";

/**
 * Compiles the closed event schema graph once into reusable matchers. A schema table never changes
 * after load, so everything that depends on the schema alone (resolved references, which JSON kinds
 * a node admits, the fields an object declares, how a union tells its branches apart) is computed
 * here, and matching a value only walks the value.
 */

/** Whether a decoded JSON value meets a schema; the value must already be plain JSON data. */
export type Matcher = (value: unknown) => boolean;

/** The JSON kinds a node's `type` admits, one bit per kind of {@link kindOf}. */
export const KIND_NULL = 0;
export const KIND_BOOLEAN = 1;
export const KIND_NUMBER = 2;
export const KIND_STRING = 3;
export const KIND_ARRAY = 4;
export const KIND_OBJECT = 5;
/** Anything that is not JSON data, such as `undefined`; a `type` never admits it. */
export const KIND_OTHER = 6;
const KIND_COUNT = 7;
const ALL_KINDS = (1 << KIND_COUNT) - 1;

const REFERENCE_PREFIX = "#/definitions/";

const TYPE_KINDS: Readonly<Record<ValidationType, number>> = {
	null: KIND_NULL,
	boolean: KIND_BOOLEAN,
	number: KIND_NUMBER,
	string: KIND_STRING,
	array: KIND_ARRAY,
	object: KIND_OBJECT,
};

/** A field an object node declares, in the schema's declaration order. */
export interface Field {
	readonly key: string;
	/** The node its value must match; undefined when the schema only requires the field. */
	readonly node: Node | undefined;
	readonly required: boolean;
}

/**
 * Candidates for an object value, picked by the value of one field every object branch requires and
 * limits to listed constants (the event name `type`, a `kind`, a version `v`).
 */
export interface Discriminator {
	readonly key: string;
	readonly candidates: ReadonlyMap<unknown, readonly Node[]>;
}

/** The branches of an `anyOf`, nested unions flattened, narrowed per value. */
export interface Union {
	/** Branches that admit each JSON kind, indexed by {@link kindOf}. */
	readonly byKind: readonly (readonly Node[])[];
	readonly discriminator: Discriminator | undefined;
}

/** One resolved schema: its own constraints, the fields and elements it constrains, its union. */
export interface Node {
	/** Bit `1 << kind` is set for each JSON kind the node's `type` admits. */
	readonly kinds: number;
	readonly literal: string | number | boolean | undefined;
	readonly members: readonly (string | number)[] | undefined;
	/** The most characters a string may hold. */
	readonly maxLength: number;
	/** Declared and required fields, checked for objects. */
	readonly fields: readonly Field[];
	/** Declared field names, for telling them from the ones `extra` constrains. */
	readonly declared: ReadonlySet<string>;
	/** What every undeclared field of an object must match. */
	readonly extra: Node | undefined;
	/** What every element of an array must match. */
	readonly items: Node | undefined;
	readonly union: Union | undefined;
	/** The rest of a schema that holds an `anyOf` beside other constraints; always met as well. */
	readonly conjunct: Node | undefined;
	/** The node constrains nothing below the value itself, so its own constraints are its verdict. */
	readonly leaf: boolean;
}

type Draft = { -readonly [K in keyof Node]: Node[K] };

const PRIMITIVE_KINDS: Readonly<Record<string, number>> = {
	boolean: KIND_BOOLEAN,
	number: KIND_NUMBER,
	string: KIND_STRING,
};

/** The JSON kind of a value as {@link Node.kinds} counts it. */
export function kindOf(value: unknown): number {
	if (value === null) return KIND_NULL;
	if (typeof value === "object") return Array.isArray(value) ? KIND_ARRAY : KIND_OBJECT;
	return PRIMITIVE_KINDS[typeof value] ?? KIND_OTHER;
}

/**
 * One node per definition, all sharing the nodes of the graph they reach. Throws when a `$ref`
 * names no definition: generation resolves every reference, so that only fires on a hand-edited
 * table.
 */
export function compileNodes<D extends Readonly<Record<string, ValidationSchema>>>(
	definitions: D,
): { readonly [Name in keyof D]: Node } {
	const compiler = new Compiler(definitions);
	const roots = Object.entries(definitions).map(([name, schema]) => [
		name,
		compiler.nodeFor(schema),
	]);
	compiler.finish();
	// `fromEntries` defines own entries, so a definition named `__proto__` is kept like any other.
	return Object.fromEntries(roots) as { readonly [Name in keyof D]: Node };
}

/**
 * Builds nodes without recursion, so neither cycles nor deep nesting in the schema graph can
 * exhaust the call stack: creating a node registers it and queues its children, linking and
 * union expansion then drain those queues (creating more nodes), and unions are derived last
 * because telling their branches apart reads the branches' linked fields.
 */
class Compiler {
	private readonly nodes = new Map<ValidationSchema, Draft>();
	/** Nodes whose fields, elements and extra fields are still to link. */
	private readonly pending: [Draft, ValidationSchema][] = [];
	/** Union nodes whose branches are still to flatten into nodes. */
	private readonly expansions: [Draft, readonly ValidationSchema[]][] = [];
	/** Union nodes with their flattened branches, whose fields must be linked before use. */
	private readonly unions: [Draft, Node[]][] = [];

	constructor(private readonly definitions: Readonly<Record<string, ValidationSchema>>) {}

	/** The node for a schema, creating it (and queueing its children) on first use. */
	nodeFor(schema: ValidationSchema): Node {
		const resolved = this.resolve(schema);
		return this.nodes.get(resolved) ?? this.create(resolved);
	}

	/** Drains the queues, then derives the unions, which need linked branches. */
	finish(): void {
		for (;;) {
			const link = this.pending.pop();
			if (link !== undefined) {
				this.link(...link);
				continue;
			}
			const expansion = this.expansions.pop();
			if (expansion === undefined) break;

			this.unions.push([expansion[0], this.flatten(expansion[1])]);
		}
		for (const [node, branches] of this.unions) node.union = unionOf(branches);
	}

	private resolve(schema: ValidationSchema): ValidationSchema {
		let resolved = schema;
		while (resolved.$ref !== undefined) {
			const name = resolved.$ref.replace(REFERENCE_PREFIX, "");
			const found = Object.hasOwn(this.definitions, name) ? this.definitions[name] : undefined;
			if (found === undefined) {
				throw new Error(`event schema reference ${resolved.$ref} is not defined`);
			}
			resolved = found;
		}
		return resolved;
	}

	private create(schema: ValidationSchema): Draft {
		const { anyOf, ...own } = schema;
		if (anyOf === undefined) {
			const node = draft(own, false);
			this.nodes.set(schema, node);
			return this.queue(node, own);
		}

		// A union beside other constraints is a union node whose conjunct holds the rest.
		const node = draft({}, true);
		this.nodes.set(schema, node);
		if (hasConstraints(own)) node.conjunct = this.queue(draft(own, false), own);
		this.expansions.push([node, anyOf]);
		return node;
	}

	private queue(node: Draft, schema: ValidationSchema): Draft {
		this.pending.push([node, schema]);
		return node;
	}

	private link(node: Draft, schema: ValidationSchema): void {
		const required = new Set(schema.required);
		node.fields = fieldKeys(schema).map((key): Field => {
			const declared =
				schema.properties !== undefined && Object.hasOwn(schema.properties, key)
					? schema.properties[key]
					: undefined;
			return {
				key,
				node: declared === undefined ? undefined : this.nodeFor(declared),
				required: required.has(key),
			};
		});
		if (schema.additionalProperties !== undefined) {
			node.extra = this.nodeFor(schema.additionalProperties);
		}
		if (schema.items !== undefined) node.items = this.nodeFor(schema.items);
	}

	/**
	 * The nodes of the branches of nested pure unions, in order; a union met again adds nothing.
	 * Creating them registers them first, so a union that reaches itself finds its node.
	 */
	private flatten(anyOf: readonly ValidationSchema[]): Node[] {
		const flat: Node[] = [];
		const visited = new Set<ValidationSchema>();
		const open: { readonly schemas: readonly ValidationSchema[]; next: number }[] = [
			{ schemas: anyOf, next: 0 },
		];
		for (let top = open.at(-1); top !== undefined; top = open.at(-1)) {
			const branch = top.schemas[top.next];
			if (branch === undefined) {
				open.pop();
				continue;
			}

			top.next += 1;
			const resolved = this.resolve(branch);
			const { anyOf: nested, ...own } = resolved;
			if (nested === undefined || hasConstraints(own)) {
				flat.push(this.nodeFor(resolved));
			} else if (!visited.has(resolved)) {
				visited.add(resolved);
				open.push({ schemas: nested, next: 0 });
			}
		}
		return flat;
	}
}

/** A node before its children are linked; `kinds` and the literals are final. */
function draft(schema: ValidationSchema, union: boolean): Draft {
	const types = schema.type === undefined ? [] : [schema.type].flat();
	return {
		kinds:
			schema.type === undefined
				? ALL_KINDS
				: types.reduce((mask, name) => mask | (1 << TYPE_KINDS[name]), 0),
		literal: schema.const,
		members: schema.enum,
		maxLength: schema.maxLength ?? Number.POSITIVE_INFINITY,
		fields: [],
		declared: new Set(Object.keys(schema.properties ?? {})),
		extra: undefined,
		items: undefined,
		union: undefined,
		conjunct: undefined,
		leaf:
			!union &&
			fieldKeys(schema).length === 0 &&
			schema.additionalProperties === undefined &&
			schema.items === undefined,
	};
}

/** A union over its branch nodes, once those are linked. */
function unionOf(branches: readonly Node[]): Union {
	const byKind = Array.from({ length: KIND_COUNT }, (_, kind) =>
		branches.filter((branch) => (branch.kinds & (1 << kind)) !== 0),
	);
	return { byKind, discriminator: discriminate(byKind[KIND_OBJECT] ?? []) };
}

/** Whether a schema constrains anything but through a union. */
function hasConstraints(schema: ValidationSchema): boolean {
	return Object.values(schema).some((keyword) => keyword !== undefined);
}

/** Declared property names, then required names that no property declares. */
function fieldKeys(schema: ValidationSchema): string[] {
	const declared = Object.keys(schema.properties ?? {});
	return [...declared, ...(schema.required ?? []).filter((key) => !declared.includes(key))];
}

/**
 * The field that separates object branches by constant, if one exists. Every branch must require it
 * and limit it to listed constants, or a value could match a branch the lookup skipped.
 */
function discriminate(branches: readonly Node[]): Discriminator | undefined {
	for (const { key } of branches[0]?.fields ?? []) {
		const candidates = new Map<unknown, Node[]>();
		const separates = branches.every((branch) => {
			const field = branch.fields.find((declared) => declared.key === key);
			const constants = constantsOf(field?.node);
			if (field?.required !== true || constants === undefined) return false;

			for (const constant of constants) {
				const group = candidates.get(constant);
				if (group === undefined) candidates.set(constant, [branch]);
				else group.push(branch);
			}
			return true;
		});
		if (separates) return { key, candidates };
	}
	return undefined;
}

/** The values a leaf node allows when it lists them, otherwise undefined. */
function constantsOf(node: Node | undefined): readonly unknown[] | undefined {
	if (node === undefined || !node.leaf) return undefined;
	return node.literal === undefined ? node.members : [node.literal];
}
