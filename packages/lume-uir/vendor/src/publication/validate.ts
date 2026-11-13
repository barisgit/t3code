import type { Action, CollectionItem, CollectionNode, Node } from "../model/types";
import { ownActions } from "./actions";
import { flatItems, holderPath, type Position, walkNode } from "./walk";

/** Optional `ctrl+`, `alt+` and `shift+` in that order, then a printable non-space, non-uppercase ASCII character or a named key. */
const KEY_CHORD =
	/^(?:ctrl\+)?(?:alt\+)?(?:shift\+)?(?:[!-@[-~]|enter|space|tab|backspace|delete|escape|up|down|left|right|pageup|pagedown|home|end)$/;

/** Clients keep Ctrl+C for interrupting, whatever has focus. */
const RESERVED_CHORD = "ctrl+c";

/**
 * The first cross-node rule `root` breaks, or `undefined`. The caller has checked the view against
 * the schema, so every node is well formed; these rules need more than one node or a stricter
 * grammar than the schema carries.
 */
export function crossNodeIssue(root: Node): string | undefined {
	const validation = new CrossNodeValidation();
	walkNode(root, {
		node(node, at) {
			validation.visitNode(node, at);
			return node;
		},
		item(item) {
			validation.visitItem(item);
			return item;
		},
	});
	return validation.issue();
}

/**
 * Identity and reference rules of one view. Collection ids are one namespace across the view; node
 * ids (containers, splits, forms, collections and any other identified node) are unique within the
 * view or item scope that holds them, so two items may each hold a form `sign-in`. One validation
 * checks one view: it owns the ids and references collected while walking it, and checks the
 * references once the walk is done.
 */
class CrossNodeValidation {
	private found: string | undefined;
	private readonly collections = new Map<string, { selectable: boolean }>();
	private readonly scopeIds = new Map<string, Set<string>>();
	private readonly references: string[] = [];
	// Collection id to the collections named by selected nodes inside its items. Drawing a selected
	// node draws those details too, so a cycle here would recurse forever in any client.
	private readonly shows = new Map<string, Set<string>>();

	/** The first rule broken: walk-order rules first, then the references they collected. */
	issue(): string | undefined {
		return this.found ?? this.referenceIssue();
	}

	visitNode(node: Node, at: Position): void {
		if (this.found !== undefined) return;
		this.found =
			legacyIssue(node) ??
			sizeIssue(node) ??
			spansIssue(node) ??
			segmentsIssue(node) ??
			this.identityIssue(node, at) ??
			this.holderIssue(node, at) ??
			structureIssue(node, at) ??
			this.recordSelected(node, at) ??
			this.collectionIssue(node);
	}

	visitItem(item: CollectionItem): void {
		if (this.found !== undefined) return;
		this.found = legacyItemIssue(item) ?? actionsIssue(item.actions ?? [], `item "${item.id}"`);
	}

	private identityIssue(node: Node, at: Position): string | undefined {
		if (node.id === undefined) return undefined;

		const ids = this.scopeIds.get(at.scope) ?? new Set<string>();
		this.scopeIds.set(at.scope, ids);
		if (ids.has(node.id)) return `Duplicate node id "${node.id}" in one ${scopeName(at)}`;
		ids.add(node.id);
		return undefined;
	}

	/** Actions need an address: an identified holder, in a collection that has an id too. */
	private holderIssue(node: Node, at: Position): string | undefined {
		const actions = ownActions(node);
		if (actions.length === 0) return undefined;
		if (!at.root && node.id === undefined)
			return `A ${node.kind} node holds actions and needs an id`;
		return actionsIssue(actions, `${node.kind} node ${holderLabel(node, at)}`);
	}

	private recordSelected(node: Node, at: Position): string | undefined {
		if (node.kind !== "selected") return undefined;

		this.references.push(node.of);
		if (at.collections.includes(node.of))
			return `A selected node for collection "${node.of}" is inside that collection's items`;
		for (const enclosing of at.collections) {
			const shown = this.shows.get(enclosing) ?? new Set<string>();
			shown.add(node.of);
			this.shows.set(enclosing, shown);
		}
		return undefined;
	}

	/**
	 * Item ids are unique within the collection, descendants included; a collection id is unique in
	 * the view; `initial` names one of the items; ids are required where something addresses them.
	 */
	private collectionIssue(node: Node): string | undefined {
		if (node.kind !== "list" && node.kind !== "tree") return undefined;

		const label = node.id ?? "(unnamed)";
		const request = collectionRequestIssue(node, label);
		if (request !== undefined) return request;
		if (node.id !== undefined) {
			if (this.collections.has(node.id)) return `Duplicate collection id "${node.id}"`;
			this.collections.set(node.id, { selectable: node.selectable === true });
		}

		const itemIds = new Set<string>();
		for (const item of flatItems(node.items)) {
			if (itemIds.has(item.id)) return `Duplicate item id "${item.id}" in collection "${label}"`;
			itemIds.add(item.id);
		}
		if (node.initial !== undefined && !itemIds.has(node.initial))
			return `Initial item "${node.initial}" is not in collection "${label}"`;

		return (
			continuesIssue(node.items, label) ??
			(node.id === undefined ? idRequiredIssue(node) : undefined)
		);
	}

	private referenceIssue(): string | undefined {
		for (const of of this.references) {
			if (this.collections.get(of)?.selectable !== true)
				return `A selected node names no selectable collection "${of}" of the view`;
		}

		const cycle = selectedCycle(this.shows);
		if (cycle) return `Selected nodes form a cycle through collections ${cycle.join(" -> ")}`;
		return undefined;
	}
}

/**
 * An item continues from an earlier item of its own level, so continuations cannot form a cycle
 * and a client lays fork lines out in one pass over the items it shows.
 */
function continuesIssue(items: readonly CollectionItem[], label: string): string | undefined {
	const earlier = new Set<string>();
	for (const item of items) {
		if (item.continues !== undefined && !earlier.has(item.continues))
			return `Item "${item.id}" continues from "${item.continues}", which is no earlier item of its level in collection "${label}"`;
		earlier.add(item.id);

		const nested = continuesIssue(item.children ?? [], label);
		if (nested !== undefined) return nested;
	}
	return undefined;
}

/** A collection nothing can address may go without an id; anything stateful or acting may not. */
function idRequiredIssue(collection: CollectionNode): string | undefined {
	const acts = flatItems(collection.items).some((item) => (item.actions ?? []).length > 0);
	if (collection.selectable === true || collection.search === true || acts)
		return "A selectable, searchable or acting collection needs an id";
	return undefined;
}

/** Rules about a node's own shape beyond the schema: panes of a split, holders in anonymous items. */
function structureIssue(node: Node, at: Position): string | undefined {
	if (node.kind === "split" && node.children.length < 2)
		return "A split needs at least two children";
	if (node.kind === "semantic" && at.inFallback)
		return `A semantic fallback holds ordinary nodes: renderer "${node.renderer}" is semantic`;
	const fields = node.kind === "form" ? fieldIssue(node) : undefined;
	if (fields !== undefined) return fields;
	if (at.anonymous && ownActions(node).length > 0)
		return `A ${node.kind} node holds actions inside a collection without an id`;
	return undefined;
}

function fieldIssue(form: Node & { kind: "form" }): string | undefined {
	const ids = new Set<string>();
	for (const field of form.fields) {
		if (ids.has(field.id)) return `Duplicate field id "${field.id}" in form "${form.id}"`;
		ids.add(field.id);
	}
	return undefined;
}

/** Vocabulary of the earlier envelope contents that only untyped publishers can still send. */
function legacyIssue(node: Node): string | undefined {
	if ("keys" in node) return "Node keys were removed: offer actions with an id instead";
	if (node.kind === "selected" && ("tree" in node || "index" in node))
		return "A selected node names a collection by `of` only: tree and index were removed";
	if ((node.kind === "list" || node.kind === "tree") && "open" in node)
		return "A collection's open index was removed: a selected node shows the detail";
	return undefined;
}

function legacyItemIssue(item: CollectionItem): string | undefined {
	return "selected" in item
		? `Item "${item.id}" carries selected contents, which were removed: use detail`
		: undefined;
}

/** A text node's spans spell its text, so what searches, copies or reads it aloud sees the same words. */
function spansIssue(node: Node): string | undefined {
	if (node.kind !== "text" || node.spans === undefined) return undefined;
	return node.spans.map((span) => span.text).join("") === node.text
		? undefined
		: "A text node's spans must spell its text";
}

/** A progress node's value is its segments' sum, so a client without segments draws the same total. */
function segmentsIssue(node: Node): string | undefined {
	if (node.kind !== "progress" || node.segments === undefined) return undefined;
	const sum = node.segments.reduce((total, segment) => total + segment.value, 0);
	return Math.abs(sum - node.value) <= 1e-9 * Math.max(1, sum)
		? undefined
		: "A progress node's value must be the sum of its segments";
}

/** A node's `min` may not exceed its `max`; a progress node's `max` is its scale, not a bound. */
function sizeIssue(node: Node): string | undefined {
	if (node.kind === "progress" || node.min === undefined || node.max === undefined)
		return undefined;
	return node.min > node.max ? `Node min ${node.min} is above its max ${node.max}` : undefined;
}

/**
 * Ids, chords and confirmation text must be unambiguous among the actions of one holder. Key hints
 * may repeat: the client resolves conflicts.
 */
function actionsIssue(actions: readonly Action[], owner: string): string | undefined {
	const ids = new Set<string>();
	for (const entry of actions) {
		if (ids.has(entry.id)) return `Duplicate action id "${entry.id}" on ${owner}`;
		ids.add(entry.id);

		if (entry.key === RESERVED_CHORD) return `Key "${entry.key}" on ${owner} is reserved`;
		if (entry.key !== undefined && !KEY_CHORD.test(entry.key))
			return `Invalid key "${entry.key}" on ${owner}`;
		if (entry.confirm === "" || (entry.destructive === true && !entry.confirm))
			return `Action "${entry.id}" on ${owner} needs confirmation text${
				entry.destructive === true ? " because it is destructive" : ""
			}`;
	}
	return undefined;
}

/**
 * A collection's `query` and `more.load` run as the user types or scrolls, not when they choose
 * them, so a client has nobody to ask: neither may confirm or be destructive.
 */
function collectionRequestIssue(node: CollectionNode, label: string): string | undefined {
	const actions = [
		["query", node.query],
		["more.load", node.more?.load],
	] as const;
	for (const [name, action] of actions)
		if (action !== undefined && (action.confirm !== undefined || action.destructive === true))
			return `The ${name} action of collection "${label}" cannot confirm or be destructive`;
	return undefined;
}

function scopeName(at: Position): string {
	return at.scope === "" ? "view" : "item";
}

function holderLabel(node: Node, at: Position): string {
	const path = holderPath(node, at);
	return path.length === 0 ? "(root)" : path.map(([, id]) => id).join("/");
}

/**
 * The first cycle in the shows graph as collection ids from a collection back to itself, found by
 * depth-first search. Self-references are rejected while visiting, so a cycle here spans two or
 * more collections.
 */
function selectedCycle(shows: ReadonlyMap<string, ReadonlySet<string>>): string[] | undefined {
	const done = new Set<string>();
	const path: string[] = [];

	const search = (collection: string): string[] | undefined => {
		const start = path.indexOf(collection);
		if (start !== -1) return [...path.slice(start), collection];
		if (done.has(collection)) return undefined;

		path.push(collection);
		for (const next of shows.get(collection) ?? []) {
			const cycle = search(next);
			if (cycle) return cycle;
		}
		path.pop();
		done.add(collection);
		return undefined;
	};

	for (const collection of shows.keys()) {
		const cycle = search(collection);
		if (cycle) return cycle;
	}
	return undefined;
}
