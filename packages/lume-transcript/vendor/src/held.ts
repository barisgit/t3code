import type { InputRecord, RunRecord, TranscriptState } from "./state";

// What an event's effects find in a state that may be a window. A windowed state holds the
// Session-wide state whole and every pending input; for each turn it holds, the head, the own
// run's head and a suffix of the turn's units through its end, a turn open at the cut whole. So
// whatever it lacks was created before the cut and stands before `earlier`. An effect applies when
// its target is held, or when it creates its target in a held container; a thing is new only when
// its creating event says so, never because it is absent. Otherwise the effect is skipped and the
// event marked `missed`, which `step` counts once in `outside`. A state that holds everything
// never misses.

/** The run of `item`; a miss when the state does not hold it. */
export function heldRun(state: TranscriptState, item: string | undefined): RunRecord | undefined {
	if (item === undefined) return undefined;
	const run = state.runs.get(item);
	if (run === undefined) state.missed = true;
	return run;
}

/**
 * The turn the run of `item` shows in, read through `turnOf`, so a run a window left out of a turn
 * it holds still finds that turn; a miss when the state does not hold the turn.
 */
export function heldTurn(state: TranscriptState, item: string): InputRecord | undefined {
	const turn = state.turnOf.get(item);
	const input = turn === undefined ? undefined : state.inputs.get(turn);
	if (input === undefined) state.missed = true;
	return input;
}

/**
 * The index of the record `id` among `run`'s records, or `"new"` when the event creates it; a
 * miss, undefined, when the run lacks it and the event does not create it.
 */
export function heldRecord(
	state: TranscriptState,
	run: RunRecord,
	id: string,
	creates: boolean,
): number | "new" | undefined {
	const index = run.byId.get(id);
	if (index !== undefined) return index;
	if (creates) return "new";
	state.missed = true;
	return undefined;
}

/** Whether the entry at `seq`, the latest read, opens a Call, so the Call's first record is new. */
export function opensCall(state: TranscriptState, seq: number): boolean {
	return state.recorded?.seq === seq && state.recorded.opens === true;
}
