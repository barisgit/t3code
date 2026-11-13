import type { ItemId } from "@repo/protocol";
import type { CollectionView } from "./contracts";

/**
 * Fetches an identity around the anchor, even outside the loaded windows. If that query hides
 * it, widens once to every depth, unfolded and unfiltered, as for an explicit Session reveal. A
 * result still catching up is not judged: its source reads may yet bring the item, so the view
 * decides on the first result that is complete or whose catch-up failed. Restoration ends as soon
 * as the item is held or the owner sets a query of its own, which it must not overwrite.
 * The caller retains selection; the returned function stops pending restoration on unmount.
 */
export function revealCollectionItem(view: CollectionView, id: ItemId): () => void {
	const generation = view.generation;
	const query = view.query;
	const stop = view.onChange(() => {
		if (!view.ready || view.generation === generation) return;
		if (view.query !== query || view.indexOf(id) !== undefined) {
			stop();
			return;
		}
		if (view.building !== undefined && view.building.failed !== true) return;
		stop();
		if (query.depth !== "all" || query.foldFinished || query.status !== undefined)
			view.setQuery({ depth: "all", foldFinished: false });
	});
	view.anchor(id);
	// An anchor alone keeps an already-held item steady; a query asks the host around its id.
	view.setQuery(query);
	return stop;
}
