import { Text } from "../builders/primitives";
import { decodeDisclosure, type View } from "../model/schema";
import {
	type CollectionItem,
	type CollectionNode,
	DISCLOSURE_RENDERER,
	INVALID_RENDERER_PREFIX,
	type Node,
	type OutputNode,
	type SelectedNode,
	type TextNode,
	type TranscriptNode,
} from "../model/types";
import { mapChildNodes } from "../publication/walk";
import { forkLines } from "./forks";
import { originOf, recordOrigin, recordPublishedRoot } from "./provenance";

/**
 * What a client draws natively: the semantic renderer keys it supports, and `owner`, the
 * publisher its placeholders name.
 */
export interface RenderContract {
	readonly renderers: ReadonlySet<string>;
	readonly owner: string;
}

/** Applies the portable renderer contract before a protocol snapshot is displayed. */
export function resolveViewForRender(view: View, contract: RenderContract): View {
	const resolved = resolveNode(view.root, contract);
	// Provenance is keyed by node identity, so a fallback shared with another view needs its own
	// root object to record this view's published root on.
	const root =
		resolved === view.root || originOf(resolved) !== resolved
			? resolved
			: recordOrigin({ ...resolved }, resolved);
	// A substituted fallback keeps the holders it was published under (see `provenance.ts`).
	recordPublishedRoot(root, view.root);
	return { uir: 1, root };
}

/** Kinds this renderer understands; snapshots from newer peers may carry others. */
const KNOWN_KINDS: ReadonlySet<string> = new Set([
	"text",
	"row",
	"column",
	"split",
	"divider",
	"key_value",
	"badge",
	"spinner",
	"progress",
	"list",
	"table",
	"log",
	"markdown",
	"code",
	"form",
	"elapsed",
	"timestamp",
	"semantic",
	"tree",
	"selected",
	"output",
	"transcript",
]);

function resolveNode(node: Node, contract: RenderContract): Node {
	if (!KNOWN_KINDS.has(node.kind)) return placeholder(contract.owner, node.kind);

	if (node.kind === "semantic" && node.renderer === DISCLOSURE_RENDERER) {
		const disclosure = decodeDisclosure(node);
		if (!disclosure || !contract.renderers.has(node.renderer))
			return resolveNode(node.fallback, contract);
		return recordOrigin(
			{
				...disclosure,
				data: { ...disclosure.data, summary: resolveNode(disclosure.data.summary, contract) },
				fallback: resolveNode(disclosure.fallback, contract),
			},
			node,
		);
	}

	// A tolerant parse's stand-in for a node it could not read names the owner whatever it falls back to.
	if (node.kind === "semantic" && node.renderer.startsWith(INVALID_RENDERER_PREFIX))
		return placeholder(contract.owner, node.renderer);

	if (node.kind === "semantic" && !contract.renderers.has(node.renderer))
		return resolveNode(node.fallback, contract);

	// A semantic node reaching here has a supported, non-disclosure renderer: its data is opaque.
	if (node.kind === "semantic") return node;

	return recordOrigin(mapChildNodes(node, { node: (child) => resolveNode(child, contract) }), node);
}

/**
 * The form of a list or tree where a client does not make it interactive: each heading and each
 * item's content with its trailing values, after its fork lines, child items indented under their
 * parent in display order, never actions, details or copy texts; the empty text when there are no
 * items.
 */
export function staticCollection(collection: CollectionNode): Node {
	const lines = staticLines(collection.items);
	if (lines.length === 0 && collection.empty !== undefined)
		lines.push(new Text(collection.empty, { emphasis: "dim" }).toNode());
	return { kind: "column", children: lines };
}

/**
 * The lines of `items` and their children, depth first. Fork lines are laid out once over every
 * row in display order, as an interactive client does, so a child row between two siblings breaks
 * a continuation path alike; a heading is drawn where it differs from the previous sibling's.
 */
function staticLines(items: readonly CollectionItem[]): Node[] {
	const rows = displayOrder(items, 0);
	const forks = forkLines(rows.map(({ item }) => item));
	// headings[depth]: the heading of the previous sibling at that depth under the same parent.
	const headings: (string | undefined)[] = [];

	return rows.flatMap(({ item, depth }, index) => {
		const group =
			item.heading === undefined || item.heading === headings[depth]
				? []
				: [new Text(item.heading, { emphasis: "strong" }).toNode()];
		headings.length = depth;
		headings[depth] = item.heading;
		// A row puts a space between its parts, so fork lines give up their last blank.
		const lead = `${"  ".repeat(depth)}${(forks[index] ?? []).join("").slice(0, -1)}`;
		const parts = [
			...(lead === "" ? [] : [new Text(lead).toNode()]),
			item.content,
			...(item.trailing ?? []),
		];
		const line: Node = parts.length === 1 ? item.content : { kind: "row", children: parts };
		return [...group, line];
	});
}

/** Items and their children depth first, each with its nesting depth. */
function displayOrder(
	items: readonly CollectionItem[],
	depth: number,
): { readonly item: CollectionItem; readonly depth: number }[] {
	return items.flatMap((item) => [
		{ item, depth },
		...displayOrder(item.children ?? [], depth + 1),
	]);
}

/** Without an interactive collection nothing is selected, so a selected node shows `none` or nothing. */
export function staticSelected(selected: SelectedNode): Node {
	return selected.none ?? { kind: "column", children: [] };
}

/** The reference text a client that does not draw a transcript shows in the node's place. */
export function transcriptReference(transcript: TranscriptNode): TextNode {
	return { kind: "text", text: `transcript://${transcript.sessionId}` };
}

/** The reference text a client that cannot read stored output shows in the node's place. */
export function outputReference(output: OutputNode): TextNode {
	return { kind: "text", text: `output://${output.ownerSessionId}/${output.outputId}` };
}

function placeholder(owner: string, kind: string): Node {
	return new Text(`Unsupported UI: ${owner}/${kind}`).toNode();
}
