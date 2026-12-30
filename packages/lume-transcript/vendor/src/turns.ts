import { shownThinking } from "./facts/thinking";
import { PersistentList } from "./list";
import type { InputRecord, RunRecord, TranscriptState } from "./state";
import type { LinkedRunView, TurnView } from "./view-types";

// The turns as a view shows them, kept by the fold as it keeps the parts: an event marks the inputs
// and runs it changed, and once it is folded only their turns are built again, each replaced in
// or appended to the persistent list, so a change costs the same however many turns came before.
// A turn's linked runs are a persistent list too, a changed one replaced at its place in it. An
// input leaves the list when another run joins it or it is withdrawn, both only while it is
// pending, so the turns after it are the inputs admitted later: those are moved up, not the earlier.

/** Marks `record` changed by the event being folded. */
export function changed(state: TranscriptState, record: InputRecord | RunRecord): void {
	state.changed.add(record);
}

/** Builds again the turns of what the event changed: linked runs first, then the turns they show in. */
export function showChanges(state: TranscriptState): void {
	if (state.changed.size === 0) return;
	// Each turn to build again, with its linked runs the event changed.
	const turns = new Map<InputRecord, RunRecord[]>();
	const turnOf = (input: InputRecord) => {
		const linked = turns.get(input) ?? [];
		turns.set(input, linked);
		return linked;
	};
	for (const record of state.changed) {
		// Only an input has a key.
		if ("key" in record) turnOf(record);
		else {
			const turn = record.turn === undefined ? undefined : state.inputs.get(record.turn);
			if (turn === undefined) continue;
			const linked = turnOf(turn);
			if (record.link !== undefined) {
				record.view = linkedView(record);
				linked.push(record);
			}
		}
	}
	state.changed.clear();
	for (const [input, linked] of turns) showTurn(state, input, linked);
}

/** Builds every turn afresh, as for a loaded state. */
export function showAll(state: TranscriptState): void {
	for (const input of state.inputs.values()) {
		const linked = input.linked.flatMap((item) => state.runs.get(item) ?? []);
		for (const run of linked) run.view = linkedView(run);
		showTurn(state, input, linked);
	}
}

/** Shows the turn of `input` as it is now, its linked runs `changed` replaced or added. */
function showTurn(state: TranscriptState, input: InputRecord, changed: readonly RunRecord[]): void {
	const at = state.turnAt.get(input.item);
	const shown = input.phase.state === "pending" || input.phase.state === "turn";
	if (!shown) {
		if (at !== undefined) hide(state, at);
		return;
	}
	let linked =
		at === undefined
			? PersistentList.empty<LinkedRunView>()
			: (state.turns.at(at) as TurnView).linked;
	for (const run of changed) {
		const view = run.view as LinkedRunView;
		// A run links once, after every run its turn view lists, so a new one goes last.
		if (run.shownAt === undefined) {
			run.shownAt = linked.length;
			linked = linked.push(view);
		} else linked = linked.with(run.shownAt, view);
	}
	const view = turnView(state, input, linked);
	if (at !== undefined) state.turns = state.turns.with(at, view);
	else {
		// Only admission shows an input, and inputs are admitted in order, so it goes last.
		state.turnAt.set(input.item, state.turns.length);
		state.turns = state.turns.push(view);
	}
}

/** Takes the turn at `at` out of the list, moving up the turns after it. */
function hide(state: TranscriptState, at: number): void {
	const later: TurnView[] = [];
	let turns = state.turns;
	for (; turns.length > at + 1; turns = turns.pop())
		later.push(turns.at(turns.length - 1) as TurnView);
	state.turnAt.delete((turns.at(at) as TurnView).item);
	turns = turns.pop();
	for (const turn of later.reverse()) {
		state.turnAt.set(turn.item, turns.length);
		turns = turns.push(turn);
	}
	state.turns = turns;
}

function turnView(
	state: TranscriptState,
	input: InputRecord,
	linked: PersistentList<LinkedRunView>,
): TurnView {
	const own = input.phase.state === "turn" ? state.runs.get(input.item) : undefined;
	const run = own === undefined ? undefined : runState(own);
	const degraded = own?.degraded ?? input.degraded;
	return {
		item: input.item,
		position: input.position,
		key: input.key,
		from: input.from,
		kind: input.kind,
		...(own?.compaction === undefined ? {} : { compaction: own.compaction }),
		input: input.input,
		...(input.presentation && { presentation: input.presentation }),
		...(input.delivery === undefined ? {} : { delivery: input.delivery }),
		state: run?.state ?? "pending",
		...(run?.failure === undefined ? {} : { failure: run.failure }),
		...(run?.stop === undefined ? {} : { stop: run.stop }),
		...times(own),
		...spent(own),
		parts: own?.shown.parts ?? PersistentList.empty(),
		linked,
		...(own === undefined ? {} : shownThinking(own)),
		...(degraded === undefined ? {} : { degraded }),
	};
}

function linkedView(run: RunRecord): LinkedRunView {
	const { state, failure, stop } = runState(run);
	return {
		item: run.item,
		call: run.link ?? "",
		state,
		...(failure === undefined ? {} : { failure }),
		...(stop === undefined ? {} : { stop }),
		...times(run),
		...spent(run),
		parts: run.shown.parts,
		...shownThinking(run),
		...(run.degraded === undefined ? {} : { degraded: run.degraded }),
	};
}

/** When a run started and ended, as a view shows them. */
function times(run: RunRecord | undefined): Pick<LinkedRunView, "startedAt" | "endedAt"> {
	return {
		...(run?.startedAt === undefined ? {} : { startedAt: run.startedAt }),
		...(run?.endedAt === undefined ? {} : { endedAt: run.endedAt }),
	};
}

/** What a run's counted steps used and cost and its compactions measured, as a view shows them. */
function spent(
	run: RunRecord | undefined,
): Pick<LinkedRunView, "usage" | "cost" | "measuredCompactions"> {
	return {
		...(run?.usage === undefined ? {} : { usage: run.usage }),
		...(run?.cost === undefined ? {} : { cost: run.cost }),
		...(run?.measuredCompactions === undefined
			? {}
			: { measuredCompactions: run.measuredCompactions }),
	};
}

/** A run's state as a turn shows it, its failure, and how its turn stopped short. */
function runState(run: RunRecord): Pick<LinkedRunView, "state" | "failure" | "stop"> {
	const { phase } = run;
	if (phase.state === "open") return { state: "running" };
	if (phase.state === "held") return { state: "held" };
	const { outcome } = phase;
	if (outcome === undefined) return { state: "running" };
	if (outcome.state === "done") return { state: "done" };
	const { failure, stop } = outcome;
	return { state: "failed", failure, ...(stop === undefined ? {} : { stop }) };
}
