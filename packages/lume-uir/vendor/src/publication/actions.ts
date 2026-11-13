import type { View } from "../model/schema";
import type { Action, Node } from "../model/types";
import { type ActionAddress, type HolderSegment, holderPath, walkNode } from "./walk";

// Action enumeration and addressing on top of the structural walk: which actions a view carries,
// and the opaque names a publishing host gives them.

/** The actions `node` itself carries: its own, a form's submit, a collection's query and load. */
export function ownActions(node: Node): readonly Action[] {
	const actions = node.actions ?? [];
	if (node.kind === "form" && node.submit !== undefined) return [...actions, node.submit];
	if (node.kind === "list" || node.kind === "tree") {
		const { query, more } = node;
		return [
			...actions,
			...(query === undefined ? [] : [query]),
			...(more === undefined ? [] : [more.load]),
		];
	}
	return actions;
}

/**
 * Every action name a well-formed view references: the `invoke.name` of node actions, collection
 * item actions and form submits. The caller has checked the view against the schema.
 */
export function actionNames(root: Node): Set<string> {
	const names = new Set<string>();
	const collect = (actions: readonly Action[] | undefined): void => {
		for (const entry of actions ?? []) names.add(entry.invoke.name);
	};

	walkNode(root, {
		node(node) {
			collect(ownActions(node));
			return node;
		},
		item(item) {
			collect(item.actions);
			return item;
		},
	});
	return names;
}

/**
 * `view` with every action's `invoke.name` replaced by `name(address, action)`, where the address
 * is the action's source holder and local id. Everything else, params and policy included, is kept,
 * and `view` is not modified. The view must have passed `publishView`: an action on an unidentified
 * node has no address and throws.
 */
export function lowerActions(
	view: View,
	name: (address: ActionAddress, action: Action) => string,
): View {
	const lower = (actions: readonly Action[], holder: readonly HolderSegment[]): Action[] =>
		actions.map((entry) => ({
			...entry,
			invoke: { ...entry.invoke, name: name({ holder, id: entry.id }, entry) },
		}));

	const root = walkNode(view.root, {
		node(node, at) {
			// Presence is not holding: an empty array or no submit publishes without an address.
			if (ownActions(node).length === 0) return node;
			if (!at.root && node.id === undefined)
				throw new Error(`A ${node.kind} node holds actions without an id`);

			const holder = holderPath(node, at);
			const actions = node.actions;
			const lowered = {
				...node,
				...(actions === undefined ? {} : { actions: lower(actions, holder) }),
			};
			if (lowered.kind === "form" && lowered.submit !== undefined)
				return { ...lowered, submit: lower([lowered.submit], holder)[0] ?? lowered.submit };
			if (lowered.kind === "list" || lowered.kind === "tree") {
				const { query, more } = lowered;
				return {
					...lowered,
					...(query === undefined ? {} : { query: lower([query], holder)[0] ?? query }),
					...(more === undefined
						? {}
						: { more: { ...more, load: lower([more.load], holder)[0] ?? more.load } }),
				};
			}
			return lowered;
		},
		item(item, at) {
			return item.actions === undefined ? item : { ...item, actions: lower(item.actions, at.path) };
		},
	});
	return { ...view, root };
}
