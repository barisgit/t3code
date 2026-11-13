import {
	compileNodes,
	KIND_ARRAY,
	KIND_OBJECT,
	KIND_STRING,
	kindOf,
	type Matcher,
	type Node,
	type Union,
} from "./event-schema-compiler";
import type { ValidationSchema } from "./event-validation";

/**
 * One matcher per definition of a schema table, compiled once. A matcher decides whether a plain
 * JSON value meets the schema with the rules of draft-07 for the keywords `ValidationSchema` lists,
 * plus one JSON rule: a field holding `undefined` is absent, as after JSON encoding.
 *
 * Matching walks the value on an explicit stack, so nesting depth is bounded by memory, not by the
 * call stack, and allocates nothing per field. Each call owns its stacks, so a value whose own
 * accessors (a proxy) start another match cannot disturb it.
 */
export function compileDefinitions<D extends Readonly<Record<string, ValidationSchema>>>(
	definitions: D,
): { readonly [Name in keyof D]: Matcher } {
	const matchers = Object.entries(compileNodes(definitions)).map(([name, root]) => [
		name,
		(value: unknown) => new Walk(root, value).matches(),
	]);
	// `fromEntries` defines own entries, so a definition named `__proto__` is kept like any other.
	return Object.fromEntries(matchers) as { readonly [Name in keyof D]: Matcher };
}

/**
 * A union with more than one branch left for a value: each is tried in turn on the stack, and a
 * failure unwinds to the entry below the failed branch's work and resumes with the next.
 */
class Choice {
	next = 1;

	constructor(readonly candidates: readonly Node[]) {}
}

/**
 * One match: pending nodes and the values they must match, in step. A {@link Choice} entry marks
 * where a union's branches started. State is per call so nothing is shared if a value's own
 * accessors (a proxy) start another match.
 */
class Walk {
	private readonly nodes: (Node | Choice)[];
	private readonly values: unknown[];

	constructor(root: Node, value: unknown) {
		this.nodes = [root];
		this.values = [value];
	}

	matches(): boolean {
		for (let node = this.nodes.pop(); node !== undefined; node = this.nodes.pop()) {
			const value = this.values.pop();
			// Reaching a union's marker means its candidate matched; the other branches are not tried.
			if (node instanceof Choice) continue;
			if (!this.step(node, value) && !this.retry()) return false;
		}
		return true;
	}

	/** Resumes the nearest union with a branch left; false when none is, so the value fails. */
	private retry(): boolean {
		for (let node = this.nodes.pop(); node !== undefined; node = this.nodes.pop()) {
			const value = this.values.pop();
			if (!(node instanceof Choice)) continue;

			const candidate = node.candidates[node.next];
			if (candidate === undefined) continue;
			node.next += 1;
			if (node.next < node.candidates.length) this.push(node, value);
			this.push(candidate, value);
			return true;
		}
		return false;
	}

	private push(node: Node | Choice, value: unknown): void {
		this.nodes.push(node);
		this.values.push(value);
	}

	/**
	 * Checks `start` against `value`: its own constraints now, its fields and elements by queueing
	 * them (or deciding them here when they constrain nothing below themselves). A union continues
	 * with its one remaining branch in place.
	 */
	private step(start: Node, value: unknown): boolean {
		const kind = kindOf(value);
		let node = start;
		for (;;) {
			if (!holds(node, value, kind)) return false;
			const { union, conjunct } = node;
			if (union === undefined) return this.descend(node, value, kind);

			if (conjunct !== undefined) this.push(conjunct, value);
			const chosen = this.choose(union, value, kind);
			if (typeof chosen === "boolean") return chosen;
			node = chosen;
		}
	}

	/**
	 * Narrows a union to the branch `value` can match. A branch that constrains nothing below the
	 * value decides at once; one branch left continues in place; several are queued as a
	 * {@link Choice}. Returns the verdict when the union is decided here.
	 */
	private choose(union: Union, value: unknown, kind: number): Node | boolean {
		let single: Node | undefined;
		let several: Node[] | undefined;
		for (const candidate of candidatesOf(union, value, kind)) {
			if (candidate.leaf) {
				if (holds(candidate, value, kind)) return true;
			} else if (single === undefined) {
				single = candidate;
			} else if (several === undefined) {
				several = [single, candidate];
			} else {
				several.push(candidate);
			}
		}
		if (several === undefined) return single ?? false;

		// `Choice.next` starts past the first branch, which runs now.
		this.push(new Choice(several), value);
		return several[0] ?? false;
	}

	/** Applies a node's field and element constraints to a value that met its own. */
	private descend(node: Node, value: unknown, kind: number): boolean {
		if (kind === KIND_OBJECT) {
			// A value reaching a matcher is plain JSON data (own enumerable data fields only).
			const record = value as Readonly<Record<string, unknown>>;
			return this.declaredFields(node, record) && this.extraFields(node, record);
		}
		if (kind === KIND_ARRAY && node.items !== undefined) {
			const elements = value as readonly unknown[];
			for (let index = 0; index < elements.length; index += 1) {
				if (!this.visit(node.items, elements[index])) return false;
			}
		}
		return true;
	}

	/** The declared fields: each required one is present and each present one meets its node. */
	private declaredFields(node: Node, record: Readonly<Record<string, unknown>>): boolean {
		for (const field of node.fields) {
			const present = ownField(record, field.key);
			if (present === undefined) {
				if (field.required) return false;
			} else if (field.node !== undefined && !this.visit(field.node, present)) {
				return false;
			}
		}
		return true;
	}

	/** The fields no property declares meet the node's `additionalProperties`. */
	private extraFields(node: Node, record: Readonly<Record<string, unknown>>): boolean {
		if (node.extra === undefined) return true;

		for (const key of Object.keys(record)) {
			const present = record[key];
			if (present !== undefined && !node.declared.has(key) && !this.visit(node.extra, present)) {
				return false;
			}
		}
		return true;
	}

	/** Decides a leaf child now and queues any other; false only when a leaf child fails. */
	private visit(child: Node, value: unknown): boolean {
		if (!child.leaf) {
			this.push(child, value);
			return true;
		}
		return holds(child, value, kindOf(value));
	}
}

/**
 * A field's value when the record owns it, else undefined. A prototype member (including one added
 * after load) is never a field of decoded data.
 */
function ownField(record: Readonly<Record<string, unknown>>, key: string): unknown {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** The union's branches that can match `value`: by the discriminating field, else by JSON kind. */
function candidatesOf(union: Union, value: unknown, kind: number): readonly Node[] {
	const { discriminator } = union;
	if (discriminator !== undefined && kind === KIND_OBJECT) {
		const record = value as Readonly<Record<string, unknown>>;
		return discriminator.candidates.get(ownField(record, discriminator.key)) ?? [];
	}
	return union.byKind[kind] ?? [];
}

/** The constraints on a value itself: `type`, `const`, `enum` and `maxLength`. */
function holds(node: Node, value: unknown, kind: number): boolean {
	if ((node.kinds & (1 << kind)) === 0) return false;
	if (node.literal !== undefined && value !== node.literal) return false;
	if (node.members !== undefined && !node.members.includes(value as string | number)) return false;
	return (
		node.maxLength === Number.POSITIVE_INFINITY ||
		kind !== KIND_STRING ||
		countsWithin(value as string, node.maxLength)
	);
}

/** Whether `text` has at most `max` characters; a string of at most `max` units needs no count. */
function countsWithin(text: string, max: number): boolean {
	if (text.length <= max) return true;

	let count = 0;
	for (const _ of text) if (++count > max) return false;
	return true;
}
