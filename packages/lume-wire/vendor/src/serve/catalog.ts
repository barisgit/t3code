import {
	cursorAfter,
	type SessionOrder,
	type SessionPage,
	type SessionSummary,
} from "@repo/session-model";
import { jsonBytes } from "../connection";

/**
 * `page` as one frame of request `id` can carry it: as it is when it fits, otherwise its longest
 * prefix that fits, its `cursor` made at the last row kept in the page's `order`, so the reader
 * pages on from there. A page whose first row alone does not fit is left whole, for the server to
 * answer `too-large`.
 */
export function fittedPage(
	id: number,
	page: SessionPage,
	order: SessionOrder,
	maxFrameBytes: number,
): SessionPage {
	if (jsonBytes({ id, value: page }) <= maxFrameBytes) return page;
	// A frame with rows is the empty frame with each row and a comma between two rows inserted, so
	// its size is summed row by row instead of encoding every prefix. Each prefix is sized with the
	// cursor it has if the page ends at it, so the page kept is sized exactly.
	let rows = 0;
	for (const [at, row] of page.items.entries()) {
		rows += jsonBytes(row) + (at === 0 ? 0 : 1);
		const cursor = cursorAfter(row, order);
		if (jsonBytes({ id, value: { items: [], cursor } }) + rows <= maxFrameBytes) continue;
		const last = page.items[at - 1];
		return last === undefined
			? page
			: { items: page.items.slice(0, at), cursor: cursorAfter(last, order) };
	}
	return page;
}

/** Keeps the counts from the same catalog cut, even if none of its scoped rows fit. */
export function fittedSummary(
	id: number,
	summary: SessionSummary,
	maxFrameBytes: number,
): SessionSummary {
	let bytes = jsonBytes({ id, value: { counts: summary.counts, items: [] } });
	for (const [at, item] of summary.items.entries()) {
		bytes += jsonBytes(item) + (at === 0 ? 0 : 1);
		if (bytes > maxFrameBytes) return { counts: summary.counts, items: summary.items.slice(0, at) };
	}
	return summary;
}
