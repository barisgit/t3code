import {
	type Action,
	type BuiltView,
	buildViewInput,
	type CollectionItem,
	type CollectionNode,
	childNodes,
	lowerActions,
	type Node,
	type NodeBuilder,
	type View,
} from "../index";

// Reads the pane views `/agents` and `/jobs` publish: one list or tree whose items carry the
// detail a selected node shows.

/** One collection item with its nested items resolved. */
export interface PaneItem {
	readonly id: string;
	readonly label?: string;
	readonly heading?: string;
	readonly verb?: string;
	readonly row: Node;
	readonly trailing: readonly Node[];
	readonly detail?: Node;
	readonly copy?: { label: string; text: string };
	readonly actions: readonly Action[];
	readonly children: readonly PaneItem[];
}

/** A published collection read as its items; see {@link paneView}. */
export interface PaneView {
	readonly empty?: string;
	/** Top-level items in display order. */
	readonly items: readonly PaneItem[];
	/** Every item, depth first. */
	readonly all: readonly PaneItem[];
	readonly item: (id: string) => PaneItem | undefined;
	/**
	 * Runs the item action `actionId` as a client's key press would: by the lowered name of its
	 * address, the one a published action carries.
	 */
	readonly press: (id: string, actionId: string, ctx?: unknown) => Promise<unknown>;
}

/** `node` and the nodes it embeds, parents first. */
function nodes(node: Node): Node[] {
	return [node, ...childNodes(node).flatMap(nodes)];
}

/**
 * The first collection of a view as its items. `input` is what an extension passes to
 * `SurfaceHandle.update`, built as the runtime does, or the result of building it; a view a
 * client holds is read with the action names it was published with. Actions are lowered as the
 * runtime does, so a holder without an id throws and a callback is reachable only through the
 * name its address gives, never through its build-local token. Throws when the view holds no
 * collection.
 */
export function paneView(input: View | NodeBuilder | BuiltView): PaneView {
	const built = "callbacks" in input ? input : buildViewInput(input);

	// Only a callback token is renamed, to a stand-in for the runtime's opaque name: a function of
	// holder path and action id alone. Any other name is a handler's or a published one's (a view
	// read from a client's state is already lowered) and stays, so a client can send it back.
	const runs = new Map<string, (ctx: unknown) => unknown>();
	const view = lowerActions(built.view, (address, action) => {
		const callback = built.callbacks.get(action.invoke.name);
		if (callback === undefined) return action.invoke.name;

		const name = `@${JSON.stringify([address.holder, address.id])}`;
		runs.set(name, callback as (ctx: unknown) => unknown);
		return name;
	});
	const collection = nodes(view.root).find(
		(node): node is CollectionNode => node.kind === "list" || node.kind === "tree",
	);
	if (collection === undefined) throw new Error("the view holds no collection");

	const item = (entry: CollectionItem): PaneItem => ({
		id: entry.id,
		...(entry.label === undefined ? {} : { label: entry.label }),
		...(entry.heading === undefined ? {} : { heading: entry.heading }),
		...(entry.verb === undefined ? {} : { verb: entry.verb }),
		row: entry.content,
		trailing: entry.trailing ?? [],
		...(entry.detail === undefined ? {} : { detail: entry.detail }),
		...(entry.copy === undefined ? {} : { copy: entry.copy }),
		actions: entry.actions ?? [],
		children: (entry.children ?? []).map(item),
	});
	const items = collection.items.map(item);
	const walk = (list: readonly PaneItem[]): PaneItem[] =>
		list.flatMap((entry) => [entry, ...walk(entry.children)]);
	const flat = walk(items);
	const find = (id: string) => flat.find((entry) => entry.id === id);

	return {
		...(collection.empty === undefined ? {} : { empty: collection.empty }),
		items,
		all: flat,
		item: find,
		async press(id, actionId, ctx) {
			const action = find(id)?.actions.find((candidate) => candidate.id === actionId);
			const run = action === undefined ? undefined : runs.get(action.invoke.name);
			if (run === undefined) throw new Error(`no ${actionId} on ${id}`);
			return run(ctx);
		},
	};
}
