import { jsonBytes, partBytes } from "./bound";
import { shownIndex } from "./parts";
import type { InputRecord, RunRecord, TranscriptState } from "./state";
import type { TurnPart } from "./view-types";

// The transcript's units, the pieces a window holds or leaves out and a page gives: a shown turn's
// head (its input), then its own run's parts, then each linked run's parts in start order. A
// unit's key is JSON: `["turn", item]` for a head, `["part", run, id]` for a part, so a key finds
// its unit through the run's own indexes (`byId`, `slots`, `linkedAt`), with no index of every
// part. A run's head is no unit: it goes with its parts. A unit stands at a position, its run's
// index in the turn and its part's in the run, and reading one reads that part and run alone, so a
// window or page reads the units it keeps and the runs they fall in, not the turns.

/** A shown turn, its runs read by index: its own first when it has one, then the linked ones. */
export interface TurnUnits {
	readonly input: InputRecord;
	readonly own: RunRecord | undefined;
	/** How many runs it has, its own and the linked ones. */
	readonly runs: number;
}

/** Where a unit stands in its turn: `run` -1 for the head, else a run's index and its part's. */
export interface Position {
	readonly run: number;
	readonly part: number;
}

export const HEAD: Position = { run: -1, part: 0 };

export function headKey(item: string): string {
	return JSON.stringify(["turn", item]);
}

export function partKey(run: string, id: string): string {
	return JSON.stringify(["part", run, id]);
}

/** The turn `input` shows; it reads none of its runs. */
export function turnUnits(state: TranscriptState, input: InputRecord): TurnUnits {
	const own = input.phase.state === "turn" ? state.runs.get(input.item) : undefined;
	return { input, own, runs: Number(own !== undefined) + input.linked.length };
}

/** The position past the turn's last unit. */
export function endOf(turn: TurnUnits): Position {
	return { run: turn.runs, part: 0 };
}

/** The run at `index`; undefined for a linked run the state does not hold, as a window left it. */
export function runAt(
	state: TranscriptState,
	turn: TurnUnits,
	index: number,
): RunRecord | undefined {
	if (turn.own !== undefined && index === 0) return turn.own;
	const item = turn.input.linked[index - Number(turn.own !== undefined)];
	return item === undefined ? undefined : state.runs.get(item);
}

/** How many parts the run at `index` shows. */
export function partsIn(state: TranscriptState, turn: TurnUnits, index: number): number {
	return runAt(state, turn, index)?.shown.parts.length ?? 0;
}

/**
 * The unit just before `at`, undefined before the head, and the lowest index of the runs the step
 * passed over, which show no part (`at.run` when it passed none).
 */
export function previous(
	state: TranscriptState,
	turn: TurnUnits,
	at: Position,
): { readonly unit: Position | undefined; readonly passed: number } {
	if (at.part > 0 || at.run < 0) {
		const unit = at.run < 0 ? undefined : { run: at.run, part: at.part - 1 };
		return { unit, passed: at.run };
	}
	for (let run = at.run - 1; run >= 0; run -= 1) {
		const length = partsIn(state, turn, run);
		if (length > 0) return { unit: { run, part: length - 1 }, passed: run + 1 };
	}
	return { unit: HEAD, passed: 0 };
}

/** The part at `at`; undefined for the head. */
export function partAt(
	state: TranscriptState,
	turn: TurnUnits,
	at: Position,
): TurnPart | undefined {
	return at.run < 0 ? undefined : runAt(state, turn, at.run)?.shown.parts.at(at.part);
}

export function keyAt(state: TranscriptState, turn: TurnUnits, at: Position): string {
	const part = partAt(state, turn, at);
	const run = runAt(state, turn, at.run);
	return part === undefined || run === undefined
		? headKey(turn.input.item)
		: partKey(run.item, part.id);
}

/** The size of the unit at `at`: the UTF-8 bytes of its JSON, the input's for a head. */
export function unitBytes(state: TranscriptState, turn: TurnUnits, at: Position): number {
	const part = partAt(state, turn, at);
	return part === undefined ? headBytes(turn.input) : partBytes(part);
}

/**
 * A head's size: its input record's JSON without `linked`, which grows with every link, so a
 * turn's head is measured once per change of its input, not of its links.
 */
export function headBytes(input: InputRecord): number {
	const { linked: _linked, ...head } = input;
	return jsonBytes(head);
}

export const samePosition = (a: Position, b: Position) => a.run === b.run && a.part === b.part;

/** A shown turn's size, as a window counts it: the bytes of each of its units. */
export function turnBytes(state: TranscriptState, input: InputRecord): number {
	const turn = turnUnits(state, input);
	let bytes = headBytes(input);
	for (let index = 0; index < turn.runs; index += 1)
		for (const part of runAt(state, turn, index)?.shown.parts ?? []) bytes += partBytes(part);
	return bytes;
}

/** The turn, its index among the shown turns, and the position of the unit `key` names in it. */
export function locate(
	state: TranscriptState,
	key: string,
): { readonly turn: TurnUnits; readonly at: number; readonly position: Position } | undefined {
	const parsed = parseKey(key);
	if (parsed === undefined) return undefined;
	const run = parsed.kind === "part" ? state.runs.get(parsed.run) : undefined;
	const item = parsed.kind === "turn" ? parsed.item : run?.turn;
	const at = item === undefined ? undefined : state.turnAt.get(item);
	const input = item === undefined ? undefined : state.inputs.get(item);
	if (at === undefined || input === undefined) return undefined;
	const turn = turnUnits(state, input);
	if (parsed.kind === "turn") return { turn, at, position: HEAD };
	if (run === undefined) return undefined;
	const index = run === turn.own ? 0 : linkedIndex(turn, run);
	const part = index === undefined ? undefined : shownIndex(run, parsed.id);
	return index === undefined || part === undefined || runAt(state, turn, index) !== run
		? undefined
		: { turn, at, position: { run: index, part } };
}

/** A linked run's index among a turn's runs, after the turn's own. */
function linkedIndex(turn: TurnUnits, run: RunRecord): number | undefined {
	if (run.linkedAt === undefined) return undefined;
	return run.linkedAt + Number(turn.own !== undefined);
}

export function parseKey(
	key: string,
):
	| { readonly kind: "turn"; readonly item: string }
	| { readonly kind: "part"; readonly run: string; readonly id: string }
	| undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(key);
	} catch {
		return undefined;
	}
	if (!Array.isArray(parsed) || !parsed.every((each) => typeof each === "string")) return undefined;
	const [kind, item, id] = parsed as string[];
	if (item === undefined) return undefined;
	if (kind === "turn" && parsed.length === 2) return { kind: "turn", item };
	if (kind === "part" && id !== undefined && parsed.length === 3)
		return { kind: "part", run: item, id };
	return undefined;
}
