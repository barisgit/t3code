import { compareRows, type SessionInfo, type SessionOrder } from "@repo/session-model";

// What a catalog watch keeps of the Sessions a query matches. A fold builds its state from a
// listing and changes it in place with each change; what its state shows a reader is immutable, so
// a change replaces the objects on its path and keeps every other one. A change copies one level
// of the arrays it touches, the native snapshots the owner chose over a persistent map (decision of
// 2026-11-05 in docs/backlog/runtime.md), and it never scans the rows it does not name.

/** One change of a catalog: Sessions added or changed, and Sessions it no longer holds. */
export interface CatalogChange {
	readonly put: readonly SessionInfo[];
	readonly remove: readonly string[];
}

/** How a catalog watch keeps the Sessions it holds. */
export interface CatalogFold<S> {
	/** The state of a listing: matching Sessions in query order. */
	initial(sessions: readonly SessionInfo[], order?: SessionOrder): S;
	/** Folds one change in place; returns whether it changed what the state shows. */
	step(state: S, change: CatalogChange): boolean;
}

/** The Sessions a catalog holds, in query order. */
export interface SessionRows {
	readonly sessions: readonly SessionInfo[];
}

/** A Session in display order, with the number of held ancestors before it. */
export interface FamilyDisplayNode {
	readonly row: SessionInfo;
	readonly depth: number;
}

/** A Session in its family: its row and its children in id order. */
export interface FamilyNode {
	readonly session: SessionInfo;
	readonly children: readonly FamilyNode[];
}

/**
 * The Sessions a catalog holds as trees: each under its parent when the catalog holds the parent,
 * else at the top, in id order at every level. For a `{ root }` query the one root is at the top.
 */
export interface SessionFamily {
	readonly roots: readonly FamilyNode[];
	/** Parent before children, in id order among siblings. Missing parents imply no completeness. */
	readonly nodes: readonly FamilyDisplayNode[];
	/** The held row of id, without walking or flattening the tree. */
	get(id: string): SessionInfo | undefined;
}

/** The rows in query order; a change copies the array once. */
export const sessionRows: CatalogFold<SessionRows> = {
	initial: (sessions, order) => new Rows(sessions, order),
	step: (state, change) => (state as Rows).step(change),
};

/** The family trees; a change copies the nodes from what it touches up to its root. */
export const sessionFamily: CatalogFold<SessionFamily> = {
	initial: (sessions) => Family.of(sessions),
	step(state, change) {
		const family = state as Family;
		for (const id of change.remove) family.remove(id);
		for (const session of change.put) family.put(session);
		return change.put.length > 0 || change.remove.length > 0;
	},
};

class Rows implements SessionRows {
	sessions: readonly SessionInfo[];

	constructor(
		sessions: readonly SessionInfo[],
		readonly order: SessionOrder = "id",
	) {
		this.sessions = sessions;
	}

	step(change: CatalogChange): boolean {
		if (change.put.length === 0 && change.remove.length === 0) return false;
		const sessions = this.sessions.slice();
		for (const id of change.remove) {
			const at =
				this.order === "id"
					? indexOf(sessions, id, rowId)
					: sessions.findIndex((row) => row.id === id);
			if (at >= 0) sessions.splice(at, 1);
		}
		for (const session of change.put) {
			if (this.order === "recent") {
				const at = sessions.findIndex((row) => row.id === session.id);
				if (at >= 0) sessions.splice(at, 1);
				sessions.push(session);
			} else {
				const at = indexOf(sessions, session.id, rowId);
				if (at >= 0) sessions[at] = session;
				else sessions.splice(-at - 1, 0, session);
			}
		}
		this.sessions =
			this.order === "recent" ? sessions.sort((a, b) => compareRows(a, b, "recent")) : sessions;
		return true;
	}
}

/**
 * The family state. `nodes` is each Session's node as `roots` holds it now; a Session sits under its
 * parent exactly when `nodes` holds the parent. `waiting` is the reverse index of the Sessions at
 * the top only because their parent is not held, by parent: a parent that arrives adopts them
 * without a scan.
 */
class Family implements SessionFamily {
	roots: readonly FamilyNode[] = [];
	readonly #nodes = new Map<string, FamilyNode>();
	readonly #waiting = new Map<string, Set<string>>();
	readonly #displayed = new WeakMap<SessionInfo, FamilyDisplayNode>();
	#displayAt = new WeakMap<SessionInfo, number>();
	readonly #replacements = new Map<number, SessionInfo>();
	#shown: { roots: readonly FamilyNode[]; nodes: readonly FamilyDisplayNode[] } | undefined;

	get nodes(): readonly FamilyDisplayNode[] {
		if (this.#shown?.roots === this.roots) return this.#shown.nodes;
		const nodes = this.#shown === undefined ? this.#flatten() : this.#replaceDisplayed();
		this.#replacements.clear();
		this.#shown = { roots: this.roots, nodes };
		return nodes;
	}

	get(id: string): SessionInfo | undefined {
		return this.#nodes.get(id)?.session;
	}

	static of(sessions: readonly SessionInfo[]): Family {
		const family = new Family();
		const held = new Set(sessions.map((session) => session.id));
		const children = new Map<string, SessionInfo[]>();
		const tops: SessionInfo[] = [];
		for (const session of [...sessions].sort((a, b) => compareIds(a.id, b.id))) {
			const { parent } = session;
			if (parent !== undefined && held.has(parent)) {
				const siblings = children.get(parent) ?? [];
				siblings.push(session);
				children.set(parent, siblings);
				continue;
			}
			tops.push(session);
			if (parent !== undefined) family.#wait(parent, session.id);
		}
		const visit: SessionInfo[] = [...tops];
		const ordered: SessionInfo[] = [];
		for (let session = visit.pop(); session !== undefined; session = visit.pop()) {
			ordered.push(session);
			visit.push(...(children.get(session.id) ?? []));
		}
		for (const session of ordered.reverse()) {
			const nested = (children.get(session.id) ?? []).map(
				(child) => family.#nodes.get(child.id) as FamilyNode,
			);
			family.#nodes.set(session.id, { session, children: nested });
		}
		family.roots = tops.map((session) => family.#nodes.get(session.id) as FamilyNode);
		return family;
	}

	put(session: SessionInfo): void {
		const held = this.#nodes.get(session.id);
		if (held !== undefined) {
			const at = this.#displayAt.get(held.session);
			if (this.#shown !== undefined && at !== undefined) {
				this.#replacements.set(at, session);
				this.#displayAt.set(session, at);
			}
			this.#place({ session, children: held.children }, (siblings, node) =>
				replaced(siblings, node),
			);
			return;
		}

		this.#shown = undefined;
		this.#replacements.clear();
		// Sessions waiting for this one leave the top and become its children.
		const adopted = this.#waiting.get(session.id);
		this.#waiting.delete(session.id);
		const children: FamilyNode[] = [];
		for (const id of adopted ?? []) {
			const child = this.#nodes.get(id);
			if (child !== undefined) children.push(child);
		}
		for (const id of adopted ?? []) this.roots = without(this.roots, id);
		const node = { session, children: children.sort(byNodeId) };
		const { parent } = session;
		if (parent !== undefined && !this.#nodes.has(parent)) this.#wait(parent, session.id);
		this.#place(node, inserted);
	}

	remove(id: string): void {
		const node = this.#nodes.get(id);
		if (node === undefined) return;
		this.#shown = undefined;
		this.#replacements.clear();
		const { parent } = node.session;
		if (parent !== undefined && this.#nodes.has(parent)) {
			const siblings = this.#nodes.get(parent)?.children ?? [];
			this.#within(parent, without(siblings, id));
		} else {
			this.roots = without(this.roots, id);
			if (parent !== undefined) this.#unwait(parent, id);
		}
		this.#nodes.delete(id);

		// Its children wait at the top for it to come back.
		for (const child of node.children) {
			this.roots = inserted(this.roots, child);
			this.#wait(id, child.session.id);
		}
	}

	/** Puts `node` among its siblings with `among`, then copies its ancestors up to the top. */
	#place(
		node: FamilyNode,
		among: (siblings: readonly FamilyNode[], node: FamilyNode) => readonly FamilyNode[],
	): void {
		let current = node;
		let place = among;
		for (;;) {
			this.#nodes.set(current.session.id, current);
			const parent = current.session.parent;
			const held = parent === undefined ? undefined : this.#nodes.get(parent);
			if (held === undefined) {
				this.roots = place(this.roots, current);
				return;
			}
			current = { session: held.session, children: place(held.children, current) };
			place = replaced;
		}
	}

	/** The held Session `id` with `children`, and its ancestors copied to hold it. */
	#within(id: string, children: readonly FamilyNode[]): void {
		const held = this.#nodes.get(id);
		if (held === undefined) return;
		this.#place({ session: held.session, children }, replaced);
	}

	/** Status/summary changes patch indexed slots; they never walk the family again. */
	#replaceDisplayed(): readonly FamilyDisplayNode[] {
		const nodes = this.#shown?.nodes.slice() ?? [];
		for (const [at, row] of this.#replacements) {
			const previous = nodes[at];
			if (previous === undefined) continue;
			const display = { row, depth: previous.depth };
			nodes[at] = display;
			this.#displayed.set(row, display);
		}
		return nodes;
	}

	/** Reprojects topology, reusing unchanged row/depth projections without reading the rows. */
	#flatten(): readonly FamilyDisplayNode[] {
		const nodes: FamilyDisplayNode[] = [];
		this.#displayAt = new WeakMap();
		const stack = this.roots.toReversed().map((node) => ({ node, depth: 0 }));
		for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
			const row = step.node.session;
			let display = this.#displayed.get(row);
			if (display?.depth !== step.depth) {
				display = { row, depth: step.depth };
				this.#displayed.set(row, display);
			}
			this.#displayAt.set(row, nodes.length);
			nodes.push(display);
			for (let i = step.node.children.length - 1; i >= 0; i--) {
				const node = step.node.children[i];
				if (node !== undefined) stack.push({ node, depth: step.depth + 1 });
			}
		}
		return nodes;
	}

	#wait(parent: string, id: string): void {
		const ids = this.#waiting.get(parent) ?? new Set<string>();
		ids.add(id);
		this.#waiting.set(parent, ids);
	}

	#unwait(parent: string, id: string): void {
		const ids = this.#waiting.get(parent);
		ids?.delete(id);
		if (ids?.size === 0) this.#waiting.delete(parent);
	}
}

const rowId = (session: SessionInfo) => session.id;
const rootId = (node: FamilyNode) => node.session.id;
const byNodeId = (a: FamilyNode, b: FamilyNode) => compareIds(rootId(a), rootId(b));

/** Ids in the order `list` pages them: by UTF-16 code unit, as JavaScript compares strings. */
function compareIds(a: string, b: string): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}

/** The index of `id` in `items` sorted by id, or `-(insertion point) - 1` when it is absent. */
function indexOf<T>(items: readonly T[], id: string, idOf: (item: T) => string): number {
	let low = 0;
	let high = items.length - 1;
	while (low <= high) {
		const middle = (low + high) >>> 1;
		const order = compareIds(idOf(items[middle] as T), id);
		if (order === 0) return middle;
		if (order < 0) low = middle + 1;
		else high = middle - 1;
	}
	return -low - 1;
}

function replaced(siblings: readonly FamilyNode[], node: FamilyNode): readonly FamilyNode[] {
	const at = indexOf(siblings, rootId(node), rootId);
	if (at < 0) return inserted(siblings, node);
	const copy = siblings.slice();
	copy[at] = node;
	return copy;
}

function inserted(siblings: readonly FamilyNode[], node: FamilyNode): readonly FamilyNode[] {
	const at = indexOf(siblings, rootId(node), rootId);
	if (at >= 0) return replaced(siblings, node);
	const copy = siblings.slice();
	copy.splice(-at - 1, 0, node);
	return copy;
}

function without(siblings: readonly FamilyNode[], id: string): readonly FamilyNode[] {
	const at = indexOf(siblings, id, rootId);
	if (at < 0) return siblings;
	const copy = siblings.slice();
	copy.splice(at, 1);
	return copy;
}
