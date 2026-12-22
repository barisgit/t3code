import type { Json } from "@repo/data";
import type { FoldPage, FoldWindow } from "@repo/fold";
import { jsonBytes } from "../bound";
import { type SavedTranscript, savedWide, saveRun } from "../save";
import type { InputRecord, RunRecord, TranscriptState } from "../state";
import {
	endOf,
	HEAD,
	keyAt,
	locate,
	type Position,
	previous,
	runAt,
	samePosition,
	type TurnUnits,
	turnBytes,
	turnUnits,
	unitBytes,
} from "../units";
import type { TurnPart, TurnView } from "../view-types";
import type { TranscriptPageTurn } from "./pages";

// The transcript cut for a reader that joins, and the pages of what it left out. A window holds
// every open turn whole (`settle.ts`), then the latest units of the closed turns that fit the bytes
// left, at least one when there is one: an open turn that never closes pins only itself. It reads,
// saves and copies the open turns and the units it keeps, whatever came before; a page reads the
// units it gives. Each reads the runs its units fall in, and the runs that show no part it steps
// over, which it carries as anchors. A state loaded from a window holds no closed unit before the
// window's `earlier`, its floor: a window cut from it stops there, so it never names a unit it
// lacks as `earlier`.

/**
 * A slice of a turn: its units from `from` up to `end`, and the runs from `first` that show no part
 * in it but stand within it, carried as anchors.
 */
interface Slice {
	readonly turn: TurnUnits;
	readonly from: Position;
	readonly end: Position;
	readonly first: number;
}

/**
 * Walks `turn`'s units back from `end`, taking each that `take` accepts, and stops before `stop`'s
 * unit when given; gives the slice taken, if any, and whether `take` refused a unit.
 */
function walkBack(
	state: TranscriptState,
	turn: TurnUnits,
	end: Position,
	take: (bytes: number) => boolean,
	stop?: Position,
): { readonly slice: Slice | undefined; readonly refused: boolean } {
	let from = end;
	let first = end.run;
	let refused = false;
	while (stop === undefined || !samePosition(from, stop)) {
		const { unit, passed } = previous(state, turn, from);
		first = Math.min(first, passed);
		if (unit === undefined) break;
		refused = !take(unitBytes(state, turn, unit));
		if (refused) break;
		from = unit;
		first = Math.min(first, Math.max(0, unit.run));
	}
	return { slice: samePosition(from, end) ? undefined : { turn, from, end, first }, refused };
}

export function windowTranscript(
	state: TranscriptState,
	bytes: number,
	floor?: string,
): FoldWindow {
	const wide = savedWide(state);
	const wideBytes = jsonBytes(wide);
	let used = wideBytes;
	const slices: Slice[] = [];
	let pinned = 0;
	for (const item of state.open) {
		const input = state.inputs.get(item) as InputRecord;
		pinned += turnBytes(state, input);
		const turn = turnUnits(state, input);
		slices.push({ turn, from: HEAD, end: endOf(turn), first: 0 });
	}
	used += pinned;

	let kept = 0;
	const take = (size: number) => {
		if (kept > 0 && used + size > bytes) return false;
		used += size;
		kept += 1;
		return true;
	};
	// The floor's turn is the oldest a reader of this state holds any closed unit of.
	const stop = floor === undefined ? undefined : locate(state, floor);
	let oldest: Slice | undefined;
	let cut = false;
	for (let at = state.turns.length - 1; at >= (stop?.at ?? 0) && !cut; at -= 1) {
		const { item } = state.turns.at(at) as TurnView;
		if (state.open.has(item)) continue;
		const turn = turnUnits(state, state.inputs.get(item) as InputRecord);
		const floorHere = stop?.at === at ? stop.position : undefined;
		const { slice, refused } = walkBack(state, turn, endOf(turn), take, floorHere);
		if (slice !== undefined) {
			oldest = slice;
			slices.push(slice);
		}
		cut = refused || floorHere !== undefined;
	}
	const earlier = cut && oldest !== undefined ? keyAt(state, oldest.turn, oldest.from) : undefined;

	slices.sort((a, b) => a.turn.input.position - b.turn.input.position);
	const saved: SavedTranscript = {
		...wide,
		inputs: slices.map(({ turn }) => turn.input),
		runs: [...slices.flatMap((slice) => savedRuns(state, slice)), ...unshownCurrent(state)],
	};
	return {
		saved: saved as unknown as Json,
		...(earlier === undefined ? {} : { earlier }),
		size: wideBytes + pinned + state.closedBytes,
	};
}

/**
 * Each run a slice stands in, with the parts it holds of it, oldest first: runs with a part in it,
 * and the runs within it that show none.
 */
function slicedRuns(state: TranscriptState, { turn, from, end, first }: Slice) {
	const runs: { readonly index: number; readonly run: RunRecord; readonly parts: TurnPart[] }[] =
		[];
	const last = end.part > 0 ? end.run : end.run - 1;
	for (let index = Math.max(0, first); index <= last; index += 1) {
		const run = runAt(state, turn, index);
		if (run === undefined) continue;
		const length = run.shown.parts.length;
		// A run before the slice's first unit gives none of its parts; the first gives from there.
		let start = index < from.run ? length : 0;
		if (index === from.run) start = from.part;
		const stop = index === end.run ? end.part : length;
		const parts: TurnPart[] = [];
		for (let part = start; part < stop; part += 1) parts.push(run.shown.parts.at(part) as TurnPart);
		if (parts.length > 0 || length === 0) runs.push({ index, run, parts });
	}
	return runs;
}

/** The runs of a slice, each with the parts the slice holds; the turn's own run always. */
function savedRuns(state: TranscriptState, slice: Slice) {
	const runs = slicedRuns(state, slice);
	const { own } = slice.turn;
	const anchor = own !== undefined && runs[0]?.run !== own ? [saveRun(own, [])] : [];
	return [
		...anchor,
		...runs.map(({ run, parts }) =>
			parts.length === run.shown.parts.length ? saveRun(run) : saveRun(run, parts),
		),
	];
}

/**
 * The run going now when no shown turn holds it, as a late result's run before it links: an
 * input it consumes joins it, so a reader needs it.
 */
function unshownCurrent(state: TranscriptState) {
	const run = state.current === undefined ? undefined : state.runs.get(state.current);
	return run === undefined || run.turn !== undefined ? [] : [saveRun(run)];
}

export function pageTranscript(
	state: TranscriptState,
	before: string,
	bytes: number,
): FoldPage | undefined {
	const found = locate(state, before);
	if (found === undefined) return undefined;
	const slices: Slice[] = [];
	let used = 0;
	let given = 0;
	const take = (size: number) => {
		if (given > 0 && used + size > bytes) return false;
		used += size;
		given += 1;
		return true;
	};
	let earlier: string | undefined;
	let { turn, at } = found;
	let end = found.position;
	for (;;) {
		const { slice, refused } = walkBack(state, turn, end, take);
		if (slice !== undefined) slices.push(slice);
		if (refused) {
			// Older units remain: name the oldest given, in this turn or the one after it.
			const oldest = slices.at(-1) as Slice;
			earlier = keyAt(state, oldest.turn, oldest.from);
			break;
		}
		if (at === 0) break;
		at -= 1;
		const { item } = state.turns.at(at) as TurnView;
		turn = turnUnits(state, state.inputs.get(item) as InputRecord);
		end = endOf(turn);
	}
	const page = { turns: slices.reverse().map((slice) => pageTurn(state, slice)) };
	return { page: page as unknown as Json, ...(earlier === undefined ? {} : { earlier }) };
}

/**
 * A slice as its turn's view shows it, with the parts and linked runs of the slice only, and none
 * of its live thinking, which is never paged.
 */
function pageTurn(state: TranscriptState, slice: Slice): TranscriptPageTurn {
	const at = state.turnAt.get(slice.turn.input.item) as number;
	const {
		parts: _parts,
		linked: _linked,
		thinking: _thinking,
		...head
	} = state.turns.at(at) as TurnView;
	const { own } = slice.turn;
	const runs = slicedRuns(state, slice);
	const linked = runs.flatMap(({ run, parts }) => {
		if (run === own || run.view === undefined) return [];
		const { parts: _all, thinking: _live, ...view } = run.view;
		return [{ ...view, parts }];
	});
	return { ...head, parts: runs.find(({ run }) => run === own)?.parts ?? [], linked };
}
