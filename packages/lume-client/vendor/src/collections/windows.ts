import type { CollectionRow, CollectionWindow, ItemId } from "@repo/protocol";

/** The id a row is known by: an item's, or a fold's own. */
export function rowId(row: CollectionRow): ItemId {
	return row.kind === "item" ? row.item.id : row.id;
}

interface HeldWindow {
	readonly start: number;
	readonly rows: readonly CollectionRow[];
}

/**
 * The windows of one revision a view holds. All of them describe the same result, so rows from
 * different windows never contradict each other; a window of another revision does not belong in
 * the set and starts a new one.
 */
export class WindowSet {
	readonly revision: number;
	readonly total: number;
	readonly building: CollectionWindow["building"];
	/** Readiness of the latest window; absence clears an earlier partial marker. */
	partial = false;
	/** Disjoint windows ordered by start. */
	#windows: HeldWindow[] = [];
	#indexes = new Map<ItemId, number>();

	constructor(first: CollectionWindow) {
		this.revision = first.revision;
		this.total = first.total;
		this.building = first.building;
		this.add(first);
	}

	/**
	 * Adds a window of this revision. Rows it overlaps are the same rows, so the held windows keep
	 * their parts outside it: a window never takes away rows it does not cover.
	 */
	add(window: CollectionWindow): void {
		this.partial = window.partial === true;
		const end = window.start + window.rows.length;
		const kept: HeldWindow[] = [];
		for (const held of this.#windows) {
			const heldEnd = held.start + held.rows.length;
			if (held.start < window.start)
				kept.push({
					start: held.start,
					rows: held.rows.slice(0, Math.min(heldEnd, window.start) - held.start),
				});
			if (heldEnd > end) {
				const from = Math.max(held.start, end);
				kept.push({ start: from, rows: held.rows.slice(from - held.start) });
			}
		}
		if (window.rows.length > 0) kept.push({ start: window.start, rows: window.rows });
		kept.sort((a, b) => a.start - b.start);
		this.#windows = kept;
		this.#reindex();
	}

	row(index: number): CollectionRow | undefined {
		const held = this.#windows.find(
			(window) => index >= window.start && index < window.start + window.rows.length,
		);
		return held?.rows[index - held.start];
	}

	indexOf(id: ItemId): number | undefined {
		return this.#indexes.get(id);
	}

	/** The first index in `[start, end)` that no window holds, undefined when all are held. */
	firstMissing(start: number, end: number): number | undefined {
		let next = Math.max(0, start);
		const stop = Math.min(end, this.total);
		for (const window of this.#windows) {
			const windowEnd = window.start + window.rows.length;
			if (windowEnd <= next) continue;
			if (window.start > next) break;
			next = windowEnd;
		}
		return next < stop ? next : undefined;
	}

	/**
	 * Forgets windows that lie wholly outside `[start, end)`, so a long scroll holds a few. The
	 * window holding `keep` (the anchor) stays wherever it is.
	 */
	keepNear(start: number, end: number, keep: ItemId | undefined): void {
		const held = keep === undefined ? undefined : this.#indexes.get(keep);
		const before = this.#windows.length;
		this.#windows = this.#windows.filter(
			(window) =>
				(window.start < end && window.start + window.rows.length > start) ||
				(held !== undefined && held >= window.start && held < window.start + window.rows.length),
		);
		if (this.#windows.length !== before) this.#reindex();
	}

	#reindex(): void {
		this.#indexes = new Map();
		for (const window of this.#windows)
			window.rows.forEach((row, offset) => {
				this.#indexes.set(rowId(row), window.start + offset);
			});
	}
}
