import { z } from "zod";
import { action, disclosure, itemCopy, itemLine, layout, nodeBranches } from "./node-schema";
import { once } from "./once";
import {
	COLORS,
	DISCLOSURE_RENDERER,
	type DisclosureNode,
	INVALID_RENDERER_PREFIX,
	type Node,
} from "./types";

const knownColors: ReadonlySet<unknown> = new Set(COLORS);

// Every schema is built on first use, so importing the package constructs none of them: a process
// that never validates (a client that only draws, a builder that only authors) does not pay for them.

/** Any node; the union's branches live in `node-schema.ts` and receive this schema to recurse. */
export const nodeSchema: () => z.ZodType<Node> = once(() =>
	z.lazy(() => z.union(nodeBranches(nodeSchema()))),
);

/**
 * Internal shape check: select ordinary branches by kind instead of trying every preceding kind.
 * Semantic nodes share a kind, so their renderer-specific branches retain union matching. Both
 * graphs derive from the same definitions; the public graph keeps its diagnostics and JSON Schema.
 * Preserve branch order within each group: tolerant parsing must produce the same stripped data.
 * The first published branch is non-semantic and anchors the non-empty discriminated union.
 */
const nodeShapeSchema: () => z.ZodType<Node> = once(() =>
	z.lazy(() => {
		const [first, ...branches] = nodeBranches(nodeShapeSchema());
		const ordinary = branches.filter((branch) => !branch.shape.kind.safeParse("semantic").success);
		const semantic = branches.filter((branch) => branch.shape.kind.safeParse("semantic").success);
		return z.union([z.discriminatedUnion("kind", [first, ...ordinary]), ...semantic]);
	}),
);

/** Shape-equivalent internal check; use `viewSchema()` when reporting errors to callers. */
export const viewShapeSchema = once(() => z.object({ uir: z.literal(1), root: nodeShapeSchema() }));

/**
 * The disclosure branch on its own: the whole node union would also accept another kind of node
 * that merely carries a `renderer` field, because object branches ignore unknown keys. Decoding
 * needs only a boolean, so reuse the client's shape graph instead of building diagnostic schemas.
 */
const disclosureSchema = once(() => disclosure(nodeShapeSchema()));

/**
 * Decode a known disclosure without interpreting arbitrary semantic data as nodes. A valid node is
 * returned as given, fields from a newer peer included, never as the schema's stripped copy.
 */
export function decodeDisclosure(node: unknown): DisclosureNode | undefined {
	return isDisclosure(node) ? node : undefined;
}

function isDisclosure(node: unknown): node is DisclosureNode {
	// Clients run this on every node they walk: rejecting other renderers first skips a failed parse.
	if (typeof node !== "object" || node === null || !("renderer" in node)) return false;
	return node.renderer === DISCLOSURE_RENDERER && disclosureSchema().safeParse(node).success;
}

/** The strict schema of a UIR document; its diagnostics name the failing branch. */
export const viewSchema = once(() => z.object({ uir: z.literal(1), root: nodeSchema() }));

/** A UIR document: the envelope version and its root node. */
export type View = z.output<ReturnType<typeof viewSchema>>;

/** The JSON Schema (draft 2020-12) of `viewSchema()`, converted on first use. */
export const uirJsonSchema = once(() => z.toJSONSchema(viewSchema(), { target: "draft-2020-12" }));

/**
 * Tolerant boundary parse: malformed or future nodes degrade IN PLACE to an
 * `invalid:<kind>` semantic node (see `futureNode`) that `resolveViewForRender` turns into an
 * attributed placeholder, while valid siblings survive untouched. Only a hopeless top level
 * (wrong version, no root object) returns undefined.
 */
export function parseViewTolerant(view: unknown): View | undefined {
	if (typeof view !== "object" || view === null || !("uir" in view) || view.uir !== 1) {
		return undefined;
	}
	if (!("root" in view) || typeof view.root !== "object" || view.root === null) return undefined;
	return { uir: 1, root: toleratedNode(view.root) };
}

function toleratedNode(node: unknown): Node {
	if (typeof node !== "object" || node === null) return futureNode(node);

	const direct = nodeShapeSchema().safeParse(node);
	if (direct.success) return direct.data;

	// Heal a copy: only its own fields matter, and decoded JSON has no others.
	const record: Record<string, unknown> = { ...node };

	// Heal the embedded children so one bad descendant cannot sink its siblings; a disclosure
	// degrades to its fallback instead.
	if (record.kind === "semantic" && record.renderer === DISCLOSURE_RENDERER) {
		return record.fallback === undefined ? futureNode(node) : toleratedNode(record.fallback);
	}

	healNode(record);
	const retried = nodeShapeSchema().safeParse(record);
	if (retried.success) return retried.data;
	return futureNode(node);
}

/** Drops a node copy's unreadable optional fields and heals the nodes it embeds, in place. */
function healNode(record: Record<string, unknown>): void {
	// A colour this client does not know (a newer peer's palette) only drops the colour.
	if ("color" in record && !knownColors.has(record.color)) delete record.color;
	healParts(record);
	healLayout(record);
	healEmbeddedNodes(record);
}

/**
 * A colour or alignment this client does not know, on a text run, a progress segment or a table
 * column, only drops that field there, as it does on a node.
 */
function healParts(record: Record<string, unknown>): void {
	for (const field of ["spans", "segments", "columns"] as const) {
		const parts = record[field];
		if (!Array.isArray(parts)) continue;
		record[field] = parts.map((part: unknown) => {
			if (typeof part !== "object" || part === null) return part;
			const healed: Record<string, unknown> = { ...part };
			if ("color" in healed && !knownColors.has(healed.color)) delete healed.color;
			if ("align" in healed && healed.align !== "start" && healed.align !== "end")
				delete healed.align;
			return healed;
		});
	}
}

/**
 * Replaces the nodes `record` embeds with their healed forms. A field of the wrong shape is left as
 * it is, so the retried parse rejects the node as a whole.
 */
function healEmbeddedNodes(record: Record<string, unknown>): void {
	const { children, value, items, fallback, none } = record;
	if (Array.isArray(children)) record.children = children.map((child) => toleratedNode(child));
	if (Array.isArray(items)) {
		record.items = items.map(toleratedItem).filter((entry) => entry !== undefined);
	}
	// Only a key-value node's `value` is a node; a progress node's is its amount.
	if (record.kind === "key_value" && value !== undefined) record.value = toleratedNode(value);
	if (fallback !== undefined) record.fallback = toleratedNode(fallback);
	if (none !== undefined) record.none = toleratedNode(none);
}

/**
 * A size, bound, priority or action this client cannot read (a newer peer's) only drops that field
 * or action, so the node keeps rendering at its natural size.
 */
function healLayout(record: Record<string, unknown>): void {
	// A progress node's `max` is its scale, not a size bound, so it is not checked as one here.
	const bounds =
		record.kind === "progress"
			? (["priority", "size", "min"] as const)
			: (["priority", "size", "min", "max"] as const);
	for (const field of bounds) {
		if (field in record && !layout()[field].safeParse(record[field]).success) delete record[field];
	}

	if ("actions" in record) healActions(record);
}

/** Keeps the actions this client can read; a holder with none left keeps an empty `actions` array. */
function healActions(record: Record<string, unknown>): void {
	const { actions } = record;
	if (!Array.isArray(actions)) {
		delete record.actions;
		return;
	}
	record.actions = actions.filter((entry) => action().safeParse(entry).success);
}

/**
 * Heals a collection item's nodes, actions and child items so one bad item cannot sink the
 * collection. An item without an id cannot be selected or acted on, so it is dropped.
 */
function toleratedItem(item: unknown): unknown {
	if (typeof item !== "object" || item === null) return undefined;
	const healed: Record<string, unknown> = { ...item };
	if (typeof healed.id !== "string") return undefined;

	const { trailing, children, detail, copy } = healed;
	healed.content = toleratedNode(healed.content);
	if (Array.isArray(trailing)) healed.trailing = trailing.map(toleratedNode);
	if (detail !== undefined) healed.detail = toleratedNode(detail);
	if (Array.isArray(children))
		healed.children = children.map(toleratedItem).filter((entry) => entry !== undefined);
	if (copy !== undefined && !itemCopy().safeParse(copy).success) delete healed.copy;
	for (const field of ["label", "heading", "verb"]) {
		if (healed[field] !== undefined && !itemLine().safeParse(healed[field]).success)
			delete healed[field];
	}
	// A reference a client cannot read only costs the item its fork line.
	if (
		healed.continues !== undefined &&
		(typeof healed.continues !== "string" || healed.continues === "")
	)
		delete healed.continues;
	if ("actions" in healed) healActions(healed);
	return healed;
}

/**
 * A node the strict schema rejects becomes a schema-valid semantic node with an `invalid:<kind>`
 * renderer: `resolveViewForRender` turns it into an attributed placeholder whatever its fallback
 * says, so degradation is in place and named, never silent, and healed parents still pass the
 * strict schema.
 */
function futureNode(node: unknown): Node {
	const kind =
		typeof node === "object" && node !== null && "kind" in node && typeof node.kind === "string"
			? node.kind
			: "malformed";
	return {
		kind: "semantic",
		renderer: `${INVALID_RENDERER_PREFIX}${kind}`,
		data: null,
		fallback: { kind: "text", text: `Unsupported UI: ${kind}` },
	};
}
