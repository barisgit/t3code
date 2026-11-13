/**
 * Fork lines of items that carry `continues`, laid out over the items a client shows. Every client
 * of this package draws them alike: the TUI's windows and fullscreen collections and the static
 * form.
 */

/** One three-column level of a fork line. */
export const FORK_SEGMENTS = {
	/** Before an item that starts a fork line with a later fork line of the same item below it. */
	branch: "├─ ",
	/** Before an item that starts the last fork line of its item. */
	last: "└─ ",
	/** Down a level while a later fork line of the same item follows. */
	rail: "│  ",
	/** A level whose fork lines have ended. */
	blank: "   ",
} as const;

/** What the layout reads of an item: its id and the id of the item it continues from. */
export interface ForkRow {
	readonly id: string;
	readonly continues?: string | undefined;
}

/**
 * Each row's fork-line segments, outermost first, for `rows` in the order a client shows them,
 * after any search. A row hangs from the row it continues from only while that row is on the
 * path of the rows shown so far, so every row shown between them continues from it and each rail
 * leads to a real later fork line; any other row starts its level's column with no segments. The
 * only continuation of a row stays in that row's column; where a row has several, each starts a
 * fork line (`├─ `, the last `└─ `) and the rows after it are indented one level.
 */
export function forkLines(rows: readonly ForkRow[]): readonly (readonly string[])[] {
	const parents = forkParents(rows);
	const continuations = new Map<number, number>();
	const lastOf = new Map<number, number>();
	for (const [index, parent] of parents.entries()) {
		if (parent < 0) continue;
		continuations.set(parent, (continuations.get(parent) ?? 0) + 1);
		lastOf.set(parent, index);
	}

	// A row's segments, and the indent the rows that continue from it start with. A parent
	// precedes its continuations, so one forward pass sees every parent's indent first.
	const segments: (readonly string[])[] = [];
	const indents: (readonly string[])[] = [];
	for (const [index, parent] of parents.entries()) {
		const above = indents[parent] ?? [];
		if (parent < 0 || continuations.get(parent) === 1) {
			segments.push(above);
			indents.push(above);
			continue;
		}
		const last = lastOf.get(parent) === index;
		segments.push([...above, last ? FORK_SEGMENTS.last : FORK_SEGMENTS.branch]);
		indents.push([...above, last ? FORK_SEGMENTS.blank : FORK_SEGMENTS.rail]);
	}
	return segments;
}

/** Each row's parent among `rows` (an index), or -1 for a row that starts its level's column. */
function forkParents(rows: readonly ForkRow[]): readonly number[] {
	const shown = new Map<string, number>();
	// The rows from the last row back to the first of its chain, and each one's place in it.
	const path: number[] = [];
	const onPath = new Map<number, number>();
	const parents: number[] = [];
	for (const [index, row] of rows.entries()) {
		const from = row.continues === undefined ? undefined : shown.get(row.continues);
		const at = from === undefined ? undefined : onPath.get(from);
		const keep = at === undefined ? 0 : at + 1;
		for (const left of path.splice(keep)) onPath.delete(left);
		onPath.set(index, path.length);
		path.push(index);
		parents.push(at === undefined || from === undefined ? -1 : from);
		shown.set(row.id, index);
	}
	return parents;
}
