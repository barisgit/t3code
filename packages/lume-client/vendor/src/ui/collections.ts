import { type CollectionItem, childNodes, type Node } from "@repo/uir";

/** Resolve local selected ids against this publication, never retain an older item's detail/actions. */
export function selectedItems(
	root: Node,
	selected: ReadonlyMap<string, string>,
): ReadonlyMap<string, CollectionItem> {
	const found = new Map<string, CollectionItem>();
	const visit = (node: Node): void => {
		if ((node.kind === "list" || node.kind === "tree") && node.id && node.selectable) {
			const id = selected.has(node.id)
				? selected.get(node.id)
				: (node.initial ?? node.items[0]?.id);
			const item = findItem(node.items, id);
			if (item) found.set(node.id, item);
		}
		for (const child of childNodes(node)) visit(child);
	};
	visit(root);
	return found;
}

function findItem(
	items: readonly CollectionItem[],
	id: string | undefined,
): CollectionItem | undefined {
	for (const item of items) {
		if (item.id === id) return item;
		const nested = findItem(item.children ?? [], id);
		if (nested) return nested;
	}
	return undefined;
}

/** Keep matching branches whole, and ancestors of matching descendants for a coherent tree. */
export function filterUirItems(
	items: readonly CollectionItem[],
	query: string,
): readonly CollectionItem[] {
	if (query === "") return items;
	return items.flatMap((item) => {
		if (itemMatches(item, query)) return [item];
		const children = filterUirItems(item.children ?? [], query);
		return children.length === 0 ? [] : [{ ...item, children: [...children] }];
	});
}

/** Search the publisher's label, otherwise the visible text-like content, not arbitrary semantic data. */
function itemMatches(item: CollectionItem, query: string): boolean {
	return (item.label ?? plainText(item.content))
		.toLocaleLowerCase()
		.includes(query.toLocaleLowerCase());
}

function plainText(node: Node): string {
	if (node.kind === "text" || node.kind === "badge") return node.text;
	if (node.kind === "code") return node.code;
	if (node.kind === "markdown") return node.markdown;
	if (node.kind === "log") return node.chunks.map((chunk) => chunk.text).join("");
	if (node.kind === "key_value") return `${node.key} ${plainText(node.value)}`;
	if (node.kind === "spinner" || node.kind === "progress") return node.label ?? "";
	if (node.kind === "table")
		return [
			...node.columns.map((column) => column.heading),
			...node.rows.flatMap((row) =>
				node.columns.map((column) =>
					Object.hasOwn(row, column.key) ? String(row[column.key] ?? "") : "",
				),
			),
		].join(" ");
	return childNodes(node).map(plainText).join(" ");
}
