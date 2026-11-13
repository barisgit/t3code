import type { CollectionItem, CollectionNode, Roles, SelectedNode } from "../model/types";
import { Builder } from "./base";
import { type ActionInput, bindAction, type Content, content } from "./view";

/** Options of a list or tree over the extension's own objects; each function maps one object. */
export interface CollectionOptions<T> extends Roles {
	/** The collection's identity: clients key selection, search and actions by it. */
	id: string;
	/** The item's content. */
	row: (object: T) => Content;
	/** Item ids, unique within the collection; defaults to the object's `id`. */
	itemId?: (object: T) => string;
	/** The item's name for search and confirmation text; defaults to its content as text. */
	label?: (object: T) => string | undefined;
	heading?: (object: T) => string | undefined;
	/** Names Enter in a command step; plain data. */
	verb?: (object: T) => string | undefined;
	/**
	 * The earlier object of the same level this one continues from; clients draw fork lines from
	 * it over the items they show.
	 */
	continues?: (object: T) => T | undefined;
	trailing?: (object: T) => readonly Content[];
	/** What a `selected` node shows while the object's item is selected. */
	detail?: (object: T) => Content;
	children?: (object: T) => readonly T[] | undefined;
	/** Whether the object's children first show folded away. */
	collapsed?: (object: T) => boolean | undefined;
	actions?: (object: T) => readonly ActionInput[];
	copy?: (object: T) => { label: string; text: string } | undefined;
	selectable?: boolean;
	search?: boolean;
	/**
	 * Searches on the publisher, for a collection that publishes only some of its items: a client
	 * sends each changed query as this action's input, a string, and filters nothing itself.
	 */
	query?: ActionInput;
	/**
	 * For a collection that publishes a stretch of its items: how many it holds back before and
	 * after them, and the action a client sends with `{ around: itemId }` or
	 * `{ edge: "start" | "end" }` to ask for another stretch.
	 */
	more?: { before: number; after: number; load: ActionInput };
	maxVisible?: number;
	empty?: string;
	/** The object whose item a client selects when it first shows the collection. */
	initial?: T;
}

/** Items over the extension's objects, and the `selected` node that shows the chosen one's detail. */
abstract class Collection<T> extends Builder<CollectionNode> {
	protected abstract readonly kind: CollectionNode["kind"];
	// A generic `id()` replaces the option, so both the node and every `selected` node read this.
	private identity: string;

	constructor(
		private readonly objects: readonly T[],
		private readonly options: CollectionOptions<T>,
	) {
		super();
		this.identity = options.id;
	}

	override id(id: string): this {
		this.identity = id;
		return super.id(id);
	}

	/**
	 * A node, placed anywhere in the view, that shows the selected item's `detail`, or `none`
	 * while nothing is selected. It names the collection by the id the collection has when the
	 * view is built, so an `id()` set later still applies.
	 */
	selected(options: { none?: Content } = {}): Selected {
		return new Selected(() => this.identity, options.none);
	}

	protected build(): CollectionNode {
		const options = this.options;
		const { empty, initial, selectable, search, query, more, maxVisible } = options;
		return {
			kind: this.kind,
			id: this.identity,
			items: this.objects.map((object) => this.item(object)),
			...(empty === undefined ? {} : { empty }),
			...(initial === undefined ? {} : { initial: this.itemId(initial) }),
			...(selectable === undefined ? {} : { selectable }),
			...(search === undefined ? {} : { search }),
			...(query === undefined ? {} : { query: bindAction(query) }),
			...(more === undefined ? {} : { more: { ...more, load: bindAction(more.load) } }),
			...(maxVisible === undefined ? {} : { maxVisible }),
			...pickRoles(options),
		};
	}

	private item(object: T): CollectionItem {
		const options = this.options;
		const label = options.label?.(object);
		const heading = options.heading?.(object);
		const verb = options.verb?.(object);
		const continues = options.continues?.(object);
		const trailing = options.trailing?.(object);
		const detail = options.detail?.(object);
		const actions = options.actions?.(object) ?? [];
		const copy = options.copy?.(object);
		const children = options.children?.(object) ?? [];
		const collapsed = options.collapsed?.(object);
		return {
			id: this.itemId(object),
			content: content(options.row(object)),
			...(label === undefined ? {} : { label }),
			...(heading === undefined ? {} : { heading }),
			...(verb === undefined ? {} : { verb }),
			...(continues === undefined ? {} : { continues: this.itemId(continues) }),
			...(trailing === undefined ? {} : { trailing: trailing.map(content) }),
			...(detail === undefined ? {} : { detail: content(detail) }),
			...(actions.length === 0 ? {} : { actions: actions.map(bindAction) }),
			...(copy === undefined ? {} : { copy }),
			...(collapsed === undefined ? {} : { collapsed }),
			...(children.length === 0 ? {} : { children: children.map((child) => this.item(child)) }),
		};
	}

	private itemId(object: T): string {
		if (this.options.itemId) return this.options.itemId(object);
		const id = (object as { id?: unknown }).id;
		if (typeof id === "string" || typeof id === "number") return String(id);
		throw new Error("Collection objects need an `id`, or the collection an `itemId` option");
	}
}

/** The role fields of `options`, left out when unset. */
function pickRoles(options: Roles): Roles {
	const { tone, emphasis, style, color } = options;
	return {
		...(tone === undefined ? {} : { tone }),
		...(emphasis === undefined ? {} : { emphasis }),
		...(style === undefined ? {} : { style }),
		...(color === undefined ? {} : { color }),
	};
}

/** Selectable, searchable items in a column. */
export class List<T> extends Collection<T> {
	protected readonly kind = "list";
}

/** A list whose items nest; clients draw it as a tree. */
export class Tree<T> extends Collection<T> {
	protected readonly kind = "tree";
}

/**
 * A `selected` node: shows the detail of the item selected in the collection named by `of`, or
 * `none` when nothing is selected. The id is read lazily because the collection's effective id
 * may be assigned after this builder is made.
 */
export class Selected extends Builder<SelectedNode> {
	constructor(
		private readonly of: () => string,
		private readonly none: Content | undefined,
	) {
		super();
	}

	protected build(): SelectedNode {
		return {
			kind: "selected",
			of: this.of(),
			...(this.none === undefined ? {} : { none: content(this.none) }),
		};
	}
}
