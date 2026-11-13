import {
	type CollectionItem,
	type CollectionNode,
	DISCLOSURE_RENDERER,
	type DisclosureNode,
	type Node,
} from "../model/types";

// The one interpretation of where nodes sit inside other nodes. Everything that reads or rewrites
// a view's structure goes through `mapChildNodes` (child positions) and `walkNode` (holders and
// scopes on top of it): child lists, validation rules, action addressing and lowering cannot
// disagree about what a node's children are. Arbitrary semantic data and form fields are never
// walked as nodes.

/**
 * One step of an action's source: a `collection` node, an `item` of the collection before it, or
 * any other identified `node`. Only identified nodes appear; the root is the empty holder.
 */
export type HolderSegment = readonly ["collection" | "item" | "node", string];

/** Where an action comes from: its holder's path and its id, unique within that holder. */
export interface ActionAddress {
	readonly holder: readonly HolderSegment[];
	readonly id: string;
}

/** Where a child node sits in its parent. */
export type ChildSlot =
	| { readonly kind: "child" }
	| { readonly kind: "fallback" }
	| {
			readonly kind: "item";
			readonly collection: CollectionNode;
			readonly item: CollectionItem;
	  };

/** Receives the typed children of one node; each returned node replaces the one given. */
export interface ChildMapper {
	node(child: Node, slot: ChildSlot): Node;
	item?(item: CollectionItem, collection: CollectionNode): CollectionItem;
}

const CHILD: ChildSlot = { kind: "child" };
const FALLBACK: ChildSlot = { kind: "fallback" };

/**
 * `node` with each node in a typed child position replaced by `map.node(child, slot)`. Container
 * and split children, a key-value `value`, a collection item's content, trailing values and detail
 * (items depth first), a selected node's `none`, and a semantic node's disclosure summary and
 * fallback are the typed positions. Returns `node` itself when nothing changed.
 */
export function mapChildNodes(node: Node, map: ChildMapper): Node {
	switch (node.kind) {
		case "row":
		case "column":
		case "split": {
			const children = mapAll(node.children, (child) => map.node(child, CHILD));
			return children === node.children ? node : { ...node, children };
		}
		case "key_value": {
			const value = map.node(node.value, CHILD);
			return value === node.value ? node : { ...node, value };
		}
		case "list":
		case "tree": {
			const items = mapItems(node, node.items, map);
			return items === node.items ? node : { ...node, items };
		}
		case "selected": {
			if (node.none === undefined) return node;
			const none = map.node(node.none, CHILD);
			return none === node.none ? node : { ...node, none };
		}
		case "semantic":
			return mapSemantic(node, map);
		case "text":
		case "divider":
		case "badge":
		case "spinner":
		case "progress":
		case "table":
		case "log":
		case "markdown":
		case "code":
		case "form":
		case "elapsed":
		case "timestamp":
		case "output":
		case "transcript":
			return node;
	}
}

/** A disclosure's fallback is its expanded content, which may hold semantic nodes of its own. */
function isDisclosure(node: Node): boolean {
	return node.kind === "semantic" && node.renderer === DISCLOSURE_RENDERER;
}

function mapSemantic(node: Node & { kind: "semantic" }, map: ChildMapper): Node {
	// A disclosure's summary is a typed child of the disclosure itself, not a fallback.
	let next: Node & { kind: "semantic" } = node;
	if (isDisclosure(node)) {
		const disclosure = node as DisclosureNode;
		const summary = map.node(disclosure.data.summary, CHILD);
		if (summary !== disclosure.data.summary)
			next = { ...disclosure, data: { ...disclosure.data, summary } };
	}

	const fallback = map.node(next.fallback, FALLBACK);
	return fallback === next.fallback ? next : { ...next, fallback };
}

function mapItems(
	collection: CollectionNode,
	items: CollectionItem[],
	map: ChildMapper,
): CollectionItem[] {
	return mapAll(items, (entry) => {
		const item = map.item?.(entry, collection) ?? entry;
		const slot: ChildSlot = { kind: "item", collection, item };
		const content = map.node(item.content, slot);
		const trailing = item.trailing && mapAll(item.trailing, (value) => map.node(value, slot));
		const detail = item.detail && map.node(item.detail, slot);
		const children = item.children && mapItems(collection, item.children, map);

		if (
			content === item.content &&
			trailing === item.trailing &&
			detail === item.detail &&
			children === item.children
		)
			return item;
		return {
			...item,
			content,
			...(trailing === undefined ? {} : { trailing }),
			...(detail === undefined ? {} : { detail }),
			...(children === undefined ? {} : { children }),
		};
	});
}

/** `values` mapped by `fn`, or `values` itself when `fn` returned every element unchanged. */
function mapAll<T>(values: T[], fn: (value: T) => T): T[] {
	const mapped = values.map(fn);
	return mapped.every((value, index) => value === values[index]) ? values : mapped;
}

/**
 * The nodes a node embeds, collection items' nodes included, in display order. Arbitrary semantic
 * data is never interpreted as nodes.
 */
export function childNodes(node: Node): Node[] {
	const found: Node[] = [];
	mapChildNodes(node, {
		node(child) {
			found.push(child);
			return child;
		},
	});
	return found;
}

/** Where a node is, as the walk reaches it. */
export interface Position {
	/** Holder path of the identified ancestors, items included; the node's own segment excluded. */
	readonly path: readonly HolderSegment[];
	/** Identifies the nearest enclosing item scope; empty at the view's own scope. */
	readonly scope: string;
	readonly root: boolean;
	/**
	 * Whether the node sits in the fallback of a semantic node that requires ordinary nodes there:
	 * every semantic node but the disclosure, whose fallback is its expanded content.
	 */
	readonly inFallback: boolean;
	/** Ids of the collections whose items hold the node, outermost first. */
	readonly collections: readonly string[];
	/** Whether an item of a collection without an id holds the node, so its holders have no address. */
	readonly anonymous: boolean;
}

/** Visits a view's nodes and items, parents before children; each returned value replaces its input. */
export interface WalkVisitor {
	node?(node: Node, at: Position): Node;
	item?(item: CollectionItem, at: Position): CollectionItem;
}

/** The segment `node` adds to its descendants' paths: present only for an identified node. */
function segmentOf(node: Node): HolderSegment | undefined {
	if (node.id === undefined) return undefined;
	return [node.kind === "list" || node.kind === "tree" ? "collection" : "node", node.id];
}

/**
 * The holder path of the actions `node` carries: empty for the root, whose identity is the
 * surface's, else the path through its identified ancestors and itself. An unidentified node has
 * no path of its own; publication refuses actions on it.
 */
export function holderPath(node: Node, at: Position): readonly HolderSegment[] {
	const own = segmentOf(node);
	return at.root || own === undefined ? at.path : [...at.path, own];
}

/** Walks `root` depth first, with each node's and item's position, and returns the rewritten tree. */
export function walkNode(root: Node, visitor: WalkVisitor): Node {
	const start: Position = {
		path: [],
		scope: "",
		root: true,
		inFallback: false,
		collections: [],
		anonymous: false,
	};
	return walk(root, start, visitor);
}

function walk(node: Node, at: Position, visitor: WalkVisitor): Node {
	const here = visitor.node?.(node, at) ?? node;
	const own = segmentOf(here);
	const inner = own === undefined ? at.path : [...at.path, own];

	return mapChildNodes(here, {
		node: (child, slot) => walk(child, childPosition(at, inner, slot, here), visitor),
		item: (item, collection) =>
			visitor.item?.(item, itemPosition(at, inner, collection, item)) ?? item,
	});
}

function itemPosition(
	at: Position,
	inner: readonly HolderSegment[],
	collection: CollectionNode,
	item: CollectionItem,
): Position {
	const path: HolderSegment[] = [...inner, ["item", item.id]];
	return {
		path,
		scope: JSON.stringify(path),
		root: false,
		inFallback: at.inFallback,
		collections: collection.id === undefined ? at.collections : [...at.collections, collection.id],
		anonymous: at.anonymous || collection.id === undefined,
	};
}

function childPosition(
	at: Position,
	inner: readonly HolderSegment[],
	slot: ChildSlot,
	parent: Node,
): Position {
	if (slot.kind === "item") return itemPosition(at, inner, slot.collection, slot.item);
	const ordinaryOnly = slot.kind === "fallback" && !isDisclosure(parent);
	return { ...at, path: inner, root: false, inFallback: at.inFallback || ordinaryOnly };
}

/** Collection items and their child items in display order (depth first). */
export function flatItems(items: readonly CollectionItem[]): CollectionItem[] {
	return items.flatMap((item) => [item, ...flatItems(item.children ?? [])]);
}
