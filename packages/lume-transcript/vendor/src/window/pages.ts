import type { Json } from "@repo/data";
import { jsonBytes } from "../bound";
import { PersistentList } from "../list";
import { pinsPart } from "../settle";
import { headKey, parseKey, partKey } from "../units";
import type { LinkedRunView, TranscriptView, TurnPart, TurnView } from "../view-types";

/** Resolves a part boundary without interpreting activity or visiting held transcript units. */
export function transcriptPrefix(
	before: string | undefined,
	ownerOfRun: (run: string) => string | undefined,
): TranscriptView["missingPrefix"] {
	const key = before === undefined ? undefined : parseKey(before);
	if (key?.kind !== "part") return undefined;
	const turn = ownerOfRun(key.run);
	return turn === undefined ? undefined : { turn, run: key.run };
}

/** The JSON payload of transcript.page, before its arrays become persistent lists. */
export type TranscriptPageTurn = Omit<TurnView, "parts" | "linked"> & {
	readonly parts: readonly TurnPart[];
	readonly linked: readonly (Omit<LinkedRunView, "parts"> & {
		readonly parts: readonly TurnPart[];
	})[];
};

/** Reads the transcript fold's page payload, not an arbitrary fold's JSON. */
export function transcriptPage(page: Json): readonly TurnView[] {
	if (page === null || typeof page !== "object" || !("turns" in page) || !Array.isArray(page.turns))
		throw new Error("Invalid transcript page");
	const turns = page.turns as unknown as readonly TranscriptPageTurn[];
	return turns.map((turn) => ({
		...turn,
		parts: PersistentList.from(turn.parts),
		linked: PersistentList.from(
			turn.linked.map((run) => ({ ...run, parts: PersistentList.from(run.parts) })),
		),
	}));
}

/** Whether the window edge rule pins the whole turn, including late running or released Calls. */
function openTranscriptTurn(turn: TurnView, visit?: () => void): boolean {
	return openRun(turn, visit) || [...turn.linked].some((run) => openRun(run, visit));
}

function openRun(run: Pick<TurnView, "state" | "parts">, visit?: () => void): boolean {
	visit?.();
	return (
		run.state === "pending" ||
		run.state === "running" ||
		run.state === "held" ||
		[...run.parts].some((part) => {
			visit?.();
			return pinsPart(part);
		})
	);
}

/** Watch indexes let a page visit only its own units, even beside a long held turn. */
export interface TranscriptLookup {
	part(run: string, id: string): TurnPart | undefined;
	linked(turn: string, run: string): number | undefined;
}

/** Earlier units added to a held turn; held heads, units and linked-run order win. */
export function mergeTranscriptTurn(
	held: TurnView,
	earlier: TurnView,
	lookup?: TranscriptLookup,
): TurnView {
	const parts = mergeParts(held, earlier, lookup);
	const indices =
		lookup === undefined
			? new Map([...held.linked].map((run, index) => [run.item, index]))
			: undefined;
	const indexOf = (id: string) =>
		lookup === undefined ? indices?.get(id) : lookup.linked(held.item, id);
	const runs = [...earlier.linked];
	const edits = new Map<number, { added: LinkedRunView[]; value?: LinkedRunView }>();
	let previous: number | undefined;
	for (const [at, run] of runs.entries()) {
		const index = indexOf(run.item);
		if (index !== undefined) {
			previous = index;
			const current = held.linked.at(index);
			if (!current) continue;
			const parts = mergeParts(current, run, lookup);
			if (parts !== current.parts)
				edits.set(index, { ...(edits.get(index) ?? { added: [] }), value: { ...current, parts } });
		} else {
			const boundary = missingRunBoundary(runs, at, previous, indexOf);
			const edit = edits.get(boundary) ?? { added: [] };
			edit.added.push(run);
			edits.set(boundary, edit);
		}
	}
	let linked = held.linked;
	if (edits.size > 0) {
		linked = PersistentList.empty();
		let start = 0;
		for (const [index, edit] of [...edits].sort((a, b) => a[0] - b[0])) {
			linked = linked.concat(held.linked.slice(start, index), PersistentList.from(edit.added));
			if (edit.value) {
				linked = linked.push(edit.value);
				start = index + 1;
			} else start = index;
		}
		linked = linked.concat(held.linked.slice(start));
	}
	return parts === held.parts && linked === held.linked ? held : { ...held, parts, linked };
}

/** A missing earlier run belongs before the next shared boundary, not before all held runs. */
function missingRunBoundary(
	runs: readonly LinkedRunView[],
	at: number,
	previous: number | undefined,
	indexOf: (id: string) => number | undefined,
): number {
	for (let next = at + 1; next < runs.length; next++) {
		const run = runs[next];
		if (run === undefined) continue;
		const found = indexOf(run.item);
		if (found !== undefined) return found;
	}
	return previous === undefined ? 0 : previous + 1;
}

function mergeParts(
	held: Pick<TurnView, "item" | "parts">,
	earlier: Pick<TurnView, "parts">,
	lookup?: TranscriptLookup,
): PersistentList<TurnPart> {
	if (held.parts === earlier.parts) return held.parts;
	const ids = lookup === undefined ? new Set([...held.parts].map((part) => part.id)) : undefined;
	const added = [...earlier.parts].filter((part) =>
		lookup === undefined ? !ids?.has(part.id) : lookup.part(held.item, part.id) === undefined,
	);
	return added.length === 0 ? held.parts : PersistentList.from(added).concat(held.parts);
}

function sameItems<T>(held: PersistentList<T>, next: readonly T[]): boolean {
	return held.length === next.length && next.every((item, index) => held.at(index) === item);
}

interface Unit {
	readonly key: string;
	readonly bytes: number;
}

const sizes = new WeakMap<object, number>();

export function transcriptPartBytes(value: object): number {
	const found = sizes.get(value);
	if (found !== undefined) return found;
	const size = jsonBytes(value);
	sizes.set(value, size);
	return size;
}

/** Encoded unit bytes, excluding duplicated run anchors and persistent-list structure. */
export function transcriptUnitBytes(turns: Iterable<TurnView>): number {
	let size = 0;
	for (const turn of turns) for (const unit of units(turn)) size += unit.bytes;
	return size;
}

export function transcriptHeadBytes(turn: TurnView): number {
	const { parts: _parts, linked: _linked, ...head } = turn;
	// Cache the head under its immutable turn; parts have their own identities and sizes.
	let size = sizes.get(turn);
	if (size === undefined) {
		size = jsonBytes(head);
		sizes.set(turn, size);
	}
	return size;
}

function* units(turn: TurnView, visit?: () => void): Iterable<Unit> {
	visit?.();
	yield { key: headKey(turn.item), bytes: transcriptHeadBytes(turn) };
	for (const run of [turn, ...turn.linked])
		for (const part of run.parts) {
			visit?.();
			yield { key: partKey(run.item, part.id), bytes: transcriptPartBytes(part) };
		}
}

/**
 * Retains open turns and every protected unit, then a recent settled suffix, at least one unit.
 * The floor is the first contiguous unit held: older protected islands cannot move that edge.
 * Heads and run anchors accompany a kept part even when their head unit lies before the edge.
 */
export function retainTranscript(
	view: TranscriptView,
	protectedView: TranscriptView,
	budget: number,
	floor: string | undefined,
	context?: {
		readonly protectedBytes: number;
		readonly pinned: ReadonlySet<string>;
		readonly visit: () => void;
	},
): {
	readonly view: TranscriptView;
	readonly earlier: string | undefined;
	readonly dropped: boolean;
} {
	const protectedKeys = new Set<string>();
	for (const turn of protectedView.turns)
		for (const unit of units(turn, context?.visit)) {
			protectedKeys.add(unit.key);
		}
	const all = [...view.turns].map((turn) => ({
		turn,
		units: [...units(turn, context?.visit)],
		open: context?.pinned.has(turn.item) === true || openTranscriptTurn(turn, context?.visit),
	}));
	let protectedBytes = 0;
	if (context !== undefined)
		for (const turn of protectedView.turns)
			for (const unit of units(turn, context.visit)) protectedBytes += unit.bytes;
	const reserved = context === undefined ? 0 : context.protectedBytes - protectedBytes;
	const { kept, oldest } = retainedKeys(
		all,
		protectedKeys,
		budget - reserved,
		floor,
		context?.visit,
	);
	let dropped = false;
	const turns: TurnView[] = [];
	for (const row of all) {
		const turn = row.open ? row.turn : retainedTurn(row.turn, row.units, kept, context?.visit);
		if (turn !== row.turn) dropped = true;
		if (turn !== undefined) turns.push(turn);
	}
	return {
		view: dropped ? { ...view, turns: PersistentList.from(turns) } : view,
		earlier: dropped ? (oldest ?? floor) : floor,
		dropped,
	};
}

interface TurnUnits {
	readonly turn: TurnView;
	readonly units: readonly Unit[];
	readonly open: boolean;
}

function retainedKeys(
	rows: readonly TurnUnits[],
	protectedKeys: ReadonlySet<string>,
	budget: number,
	floor: string | undefined,
	visit?: () => void,
) {
	let used = 0;
	for (const row of rows)
		for (const unit of row.units) {
			visit?.();
			if (row.open || protectedKeys.has(unit.key)) used += unit.bytes;
		}
	const kept = new Set(protectedKeys);
	let oldest: string | undefined;
	for (const unit of settledBack(rows, floor, visit)) {
		const additional = protectedKeys.has(unit.key) ? 0 : unit.bytes;
		if (oldest !== undefined && used + additional > budget) break;
		used += additional;
		oldest = unit.key;
		kept.add(unit.key);
	}
	return { kept, oldest };
}

function* settledBack(
	rows: readonly TurnUnits[],
	floor: string | undefined,
	visit?: () => void,
): Iterable<Unit> {
	for (let at = rows.length - 1; at >= 0; at--) {
		const row = rows[at];
		if (row === undefined) continue;
		for (let index = row.units.length - 1; index >= 0; index--) {
			const unit = row.units[index];
			if (unit === undefined) continue;
			visit?.();
			if (!row.open) yield unit;
			if (unit.key === floor) return;
		}
	}
}

function retainedTurn(
	turn: TurnView,
	units: readonly Unit[],
	kept: ReadonlySet<string>,
	visit?: () => void,
): TurnView | undefined {
	if (
		!units.some((unit) => {
			visit?.();
			return kept.has(unit.key);
		})
	)
		return undefined;
	const take = (run: Pick<LinkedRunView, "item" | "parts">) => {
		const parts = [...run.parts].filter((part) => {
			visit?.();
			return kept.has(partKey(run.item, part.id));
		});
		return parts.length === run.parts.length ? run.parts : PersistentList.from(parts);
	};
	const parts = take(turn);
	const linked = [...turn.linked].map((run) => {
		const parts = take(run);
		return parts === run.parts ? run : { ...run, parts };
	});
	// A head carried only as an anchor is not dropped again on every retention pass.
	if (parts === turn.parts && sameItems(turn.linked, linked)) return turn;
	return { ...turn, parts, linked: PersistentList.from(linked) };
}
