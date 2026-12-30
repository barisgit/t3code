import { heldRun } from "../held";
import type { TranscriptState } from "../state";
import { changed } from "../turns";
import type { RecordedUsage } from "../view-types";

// What a provider counted around a compaction, beside the estimates its edit recorded. It is kept on
// the compaction's run, not in its part: a part finished when it was recorded never changes, so a
// reader given each finished part once (`finishedParts`) is told of a compaction at once.

/** An edit in the run `run`, recorded as the part `id`: the next measured step says what it left. */
export function compactedAt(state: TranscriptState, run: string | undefined, id: string): void {
	const { measured } = state;
	// What was counted before held what the edit replaced, and a new edit ends the wait of an earlier.
	delete state.measured;
	delete state.unmeasured;
	if (run === undefined) return;
	state.unmeasured = { run, id, ...(measured === undefined ? {} : { before: measured }) };
}

/** An answered conversation step's usage. A provider that counted no input measured nothing. */
export function measuredBy(state: TranscriptState, usage: RecordedUsage | undefined): void {
	const after = usage?.inputTokens;
	if (after === undefined || after === 0) return;
	// The reply is in the context that a compaction after it replaces.
	state.measured = after + (usage?.outputTokens ?? 0);

	const { unmeasured } = state;
	if (unmeasured === undefined) return;
	delete state.unmeasured;
	const run = heldRun(state, unmeasured.run);
	if (run === undefined) return;
	const { id, before } = unmeasured;
	const sizes = { ...(before === undefined ? {} : { before }), after };
	run.measuredCompactions = { ...run.measuredCompactions, [id]: sizes };
	changed(state, run);
}
