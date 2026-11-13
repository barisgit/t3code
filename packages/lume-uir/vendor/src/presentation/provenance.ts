import type { Node } from "../model/types";

// A client draws a derived tree: fallbacks replace semantic nodes and placements wrap or rewrite
// containers. An action's address belongs to the published tree (see `HolderSegment`), so a
// derived node records which published node it stands for and the derived root records the
// published root. Provenance is the one way the two meet; nobody reconstructs addresses from the
// derived tree, where a fallback may have become the root and a wrapper a new parent.

const origins = new WeakMap<Node, Node>();
const roots = new WeakMap<Node, Node>();

/**
 * Marks `shown`, a node a client draws in place of `source`, as standing for it, and returns
 * `shown`. Chains collapse: whatever `source` stands for, `shown` stands for. A node that is
 * `source` itself needs no mark.
 */
export function recordOrigin<T extends Node>(shown: T, source: Node): T {
	if (shown !== source) origins.set(shown, originOf(source));
	return shown;
}

/** The published node `node` stands for; `node` itself when nothing derived it. */
export function originOf(node: Node): Node {
	return origins.get(node) ?? node;
}

/**
 * Marks `shown` as the root of a derived tree whose published root is `published`. A fallback may
 * become the drawn root, so the published root is not recoverable from the nodes alone.
 */
export function recordPublishedRoot(shown: Node, published: Node): void {
	roots.set(shown, roots.get(published) ?? published);
}

/** The root of the published tree a drawn root derives from; the root itself when it is published. */
export function publishedRootOf(shown: Node): Node {
	return roots.get(shown) ?? shown;
}
