import { type View, viewShapeSchema } from "./schema";

/** A bounded body and which end survives when it exceeds the client's budget. */
export interface BoundedBody<V> {
	readonly body: V;
	readonly keep: "start" | "end";
}

/**
 * What a transcript item shows under its heading row in each disclosure form. The row carries the
 * producer's name, summary facts and status; the client adds its spinner, clock, gutter and
 * selection. Every form is a view of any shape the vocabulary allows. `preview` and `live` exist
 * only on an item that can open, so a body no density can reach cannot be declared.
 */
export type ItemForms<V> =
	| { readonly row: V }
	| {
			readonly row: V;
			/** The full body. */
			readonly open: V;
			/** What a mid density rests at. Absent: the item rests closed there. */
			readonly preview?: BoundedBody<V>;
			/** What the item shows while it is the latest activity. Absent: it is never held. */
			readonly live?: BoundedBody<V>;
	  };

const isView = (value: unknown): value is View => viewShapeSchema().safeParse(value).success;

function isBounded(value: unknown): value is BoundedBody<View> {
	if (typeof value !== "object" || value === null) return false;
	const { body, keep } = value as { body?: unknown; keep?: unknown };
	return isView(body) && (keep === "start" || keep === "end");
}

/**
 * The forms `value` is when it is well formed: a view as `row`, and for an item that opens a view
 * as `open` with `preview` and `live`, when present, bounded views. Undefined for anything else,
 * which includes a `preview` or `live` without `open`.
 */
export function itemForms(value: unknown): ItemForms<View> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { row, open, preview, live } = value as Record<string, unknown>;
	if (!isView(row)) return undefined;
	if (open === undefined) {
		return preview === undefined && live === undefined ? { row } : undefined;
	}
	if (!isView(open)) return undefined;
	if (preview !== undefined && !isBounded(preview)) return undefined;
	if (live !== undefined && !isBounded(live)) return undefined;
	return {
		row,
		open,
		...(preview === undefined ? {} : { preview }),
		...(live === undefined ? {} : { live }),
	};
}
