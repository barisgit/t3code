import type { View } from "../model/schema";
import type { CollectionNode, Node } from "../model/types";
import { childNodes, flatItems } from "./walk";

/** A step's choice list, and what a client needs to present and answer it. */
export interface ChoiceList {
	readonly list: CollectionNode & { readonly kind: "list"; readonly id: string };
	readonly id: string;
	/** The id of every item, nested children included; unique within the list. */
	readonly itemIds: ReadonlySet<string>;
	/** The view around the list: the view with the list replaced by an empty column. */
	readonly context: View;
}

/**
 * The choice list of a view, which hosts admit and clients present from this one definition.
 *
 * The view holds exactly one list anywhere (a list inside another list's item counts, and so
 * does one in a semantic node's fallback), and that list has an explicit `id`, is `selectable`
 * and has unique item ids. It sits where a client lays content out: reached from the root through
 * rows, columns and key/value pairs only, so a list a semantic node's fallback or summary hides is
 * never the choice. The view has no form, tree, selected node, split or resizable container (the
 * split of a list beside its detail). Display nodes may surround the list. An item's `verb` is
 * plain data that names Enter; it never takes part in the definition.
 */
export function choiceList(view: View): ChoiceList | undefined {
	const lists: CollectionNode[] = [];
	const stack: Node[] = [view.root];
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (node.kind === "form" || node.kind === "split" || node.kind === "selected") return undefined;
		if ((node.kind === "row" || node.kind === "column") && node.resizable === true)
			return undefined;
		if (node.kind === "tree") return undefined;
		if (node.kind === "list") lists.push(node);
		stack.push(...childNodes(node));
	}

	const [only] = lists;
	if (lists.length !== 1 || only?.id === undefined || only.selectable !== true) return undefined;

	const itemIds = new Set<string>();
	for (const item of flatItems(only.items)) {
		if (itemIds.has(item.id)) return undefined;
		itemIds.add(item.id);
	}

	const root = withoutList(view.root, only);
	if (root === undefined) return undefined;
	return {
		list: { ...only, kind: "list", id: only.id },
		id: only.id,
		itemIds,
		context: { ...view, root },
	};
}

/** `node` with `list` replaced by an empty column, or undefined when layout nodes do not reach it. */
function withoutList(node: Node, list: CollectionNode): Node | undefined {
	if (node === list) return { kind: "column", children: [] };
	if (node.kind === "key_value") {
		const value = withoutList(node.value, list);
		return value === undefined ? undefined : { ...node, value };
	}
	if (node.kind !== "row" && node.kind !== "column") return undefined;

	let found = false;
	const children = node.children.map((child) => {
		const replaced = withoutList(child, list);
		if (replaced === undefined) return child;
		found = true;
		return replaced;
	});
	return found ? { ...node, children } : undefined;
}
