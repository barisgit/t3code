import type { CollectionId, CollectionRow, FoldCounts, ItemStatus } from "@repo/protocol";

/** Live collection states, shared by lists and output readers. */
export function isCollectionRunning(status: ItemStatus): boolean {
	return status === "working" || status === "waiting" || status === "queued";
}

/** A depth-limited fold may contain live work; only fully ended members read as finished. */
export function collectionFoldLabel(counts: FoldCounts): string {
	return `${counts.total} ${foldHasRunning(counts) ? "more" : "finished"}`;
}

/** Counts of the supplied rows, including folded members. Not a whole-collection census. */
export interface CollectionCounts extends FoldCounts {
	readonly undelivered: number;
	/** Visible agents with their own needs, never double-counting overlapping subtree rollups. */
	readonly needsYou: number;
}

/** Fold rows count their members, never themselves. Hidden attention is not available on folds. */
export function collectionCounts(rows: readonly CollectionRow[]): CollectionCounts {
	const byStatus: Partial<Record<ItemStatus, number>> = {};
	let total = 0;
	let undelivered = 0;
	let needsYou = 0;
	for (const row of rows) {
		if (row.kind === "fold") {
			total += row.counts.total;
			for (const [status, count] of Object.entries(row.counts.byStatus)) {
				const key = status as ItemStatus;
				byStatus[key] = (byStatus[key] ?? 0) + count;
			}
		} else {
			total += 1;
			byStatus[row.item.status] = (byStatus[row.item.status] ?? 0) + 1;
			if (row.item.undelivered) undelivered += 1;
			if (row.item.needsYou?.own.length) needsYou += 1;
		}
	}
	return { total, byStatus, undelivered, needsYou };
}

/** A display group retains the host's row order and complete loaded subtrees. */
export interface CollectionGroup {
	readonly title: string;
	readonly rows: readonly CollectionRow[];
	/** Visible top-level items; hidden subtrees cannot supply a top-level census. */
	readonly count: number;
	/** Members hidden by top-level folds, which can include nested calls. */
	readonly folded: number;
}

/**
 * Family order is authoritative. Calls group top-level jobs without detaching a nested call from
 * its parent, even when their statuses differ. Call names and labels are opaque displayed data.
 * Supply a continuous prefix; a later page may append children to its last group.
 */
export function collectionGroups(
	collection: CollectionId,
	rows: readonly CollectionRow[],
): readonly CollectionGroup[] {
	if (collection === "family")
		return [{ title: "Agents", rows, count: collectionCounts(rows).total, folded: 0 }];
	const groups = ["Needs a look", "Running", "Ended"].map((title) => ({
		title,
		rows: [] as CollectionRow[],
		count: 0,
		folded: 0,
	}));
	let group = groups[2];
	for (const row of rows) {
		if (row.depth === 0) {
			const attention = needsLook(row);
			const running =
				row.kind === "item" ? isCollectionRunning(row.item.status) : foldHasRunning(row.counts);
			group = groups[2];
			if (running) group = groups[1];
			if (attention) group = groups[0];
			if (group && row.kind === "fold") group.folded += row.counts.total;
			if (group && row.kind === "item") group.count += 1;
		}
		group?.rows.push(row);
	}
	return groups.filter((entry) => entry.rows.length > 0);
}

function foldHasRunning(counts: FoldCounts): boolean {
	return Object.entries(counts.byStatus).some(
		([status, count]) => count > 0 && isCollectionRunning(status as ItemStatus),
	);
}

/** A mixed fold containing a failure or unknown outcome must not hide under ordinary Ended. */
function needsLook(row: CollectionRow): boolean {
	if (row.kind === "fold")
		return (row.counts.byStatus.failed ?? 0) + (row.counts.byStatus.lost ?? 0) > 0;
	return (
		row.item.undelivered === true || row.item.status === "failed" || row.item.status === "lost"
	);
}
