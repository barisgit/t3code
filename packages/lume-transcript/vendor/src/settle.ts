import type { CallStatus } from "@repo/session-model";
import { partBytes } from "./bound";
import type { InputRecord, RunRecord, Share, Tally, TranscriptState } from "./state";
import { headBytes } from "./units";
import type { TurnPart } from "./view-types";

// Which turns a window pins. A turn is open while its input is pending, any of its runs (its own or
// a linked one) has not ended with its outcome, or any of their tool or wait Calls is running or
// waiting, a yielded one included. A Call's outcome may come after its run ended (one never awaited, or one
// cancelled through a kept handle), and a released Call's result streams into its turn through a
// linked run, so those pin. What may never come does not: an `unknown` Call may wait on a person
// for good, and so may a final released Call's result. Such a late change reaches a closed turn,
// which reopens on the host if it runs again; a reader that does not hold its target counts the
// event as outside its state (`held.ts`). That a turn closes at all rests on the kernel giving
// each Call a final status: a cancelled run's end records `call.cancelled` for each Call without
// an outcome, and an ended run's orphaned Calls are `unknown` once it opens again.
//
// Each shown turn keeps a tally of its held runs (`Tally`): each run's share, what it added when it
// last changed, is taken back and added again as it is now, so a change costs one run's share
// however many runs or parts its turn has. `closedBytes` holds each closed turn's bytes.

const NO_SHARE: Share = { live: 0, unsettled: 0, bytes: 0 };

/** Whether a Call in `status` pins its turn: its outcome or its result is still to come. */
export function pins(status: CallStatus | undefined): boolean {
	return status === "running" || status === "waiting";
}

/** A tool or wait Call of `run` moved from `before` (undefined at its first record) to `status`. */
export function callMoved(
	run: RunRecord,
	before: CallStatus | undefined,
	status: CallStatus,
): void {
	run.unsettled += Number(pins(status)) - Number(pins(before));
}

/**
 * Brings the tallies of the turns the event being folded changed up to date, then opens or closes
 * each and moves `closedBytes` with it. Call it before the changed records are shown, while
 * `changed` still names them.
 */
export function settle(state: TranscriptState): void {
	const turns = new Set<string>();
	for (const record of state.changed) {
		if ("key" in record) {
			tallyOf(state, record.item).head = headBytes(record);
			turns.add(record.item);
		} else if (record.turn !== undefined) {
			share(tallyOf(state, record.turn), record);
			turns.add(record.turn);
		}
	}
	for (const item of turns) place(state, item);
}

function tallyOf(state: TranscriptState, item: string): Tally {
	let tally = state.tallies.get(item);
	if (tally === undefined) {
		tally = { live: 0, unsettled: 0, head: 0, parts: 0, counted: 0 };
		state.tallies.set(item, tally);
	}
	return tally;
}

/** Takes back what `run` last added to `tally` and adds what it adds now. */
function share(tally: Tally, run: RunRecord): void {
	const before = run.share ?? NO_SHARE;
	const now: Share = {
		live: Number(run.phase.state !== "ended" || run.phase.outcome === undefined),
		unsettled: run.unsettled,
		bytes: run.bytes,
	};
	tally.live += now.live - before.live;
	tally.unsettled += now.unsettled - before.unsettled;
	tally.parts += now.bytes - before.bytes;
	run.share = now;
}

/** Opens or closes the turn of `item` by its tally, counting its bytes in `closedBytes` while closed. */
function place(state: TranscriptState, item: string): void {
	const input = state.inputs.get(item) as InputRecord;
	const tally = state.tallies.get(item) as Tally;
	const { state: phase } = input.phase;
	// An input another run joined, or one withdrawn, is no turn: its bytes are not a turn's.
	const shown = phase === "pending" || phase === "turn";
	const open = shown && (phase === "pending" || tally.live > 0 || tally.unsettled > 0);
	const counted = shown && !open ? tally.head + tally.parts : 0;
	state.closedBytes += counted - tally.counted;
	tally.counted = counted;
	if (open) state.open.add(item);
	else state.open.delete(item);
}

/**
 * A loaded state's tallies, open turns and `closedBytes`, from what it holds: each run's pinning
 * Calls and bytes, then each held run's share in its turn.
 */
export function settledAfterLoad(state: TranscriptState): void {
	for (const run of state.runs.values()) {
		run.unsettled = 0;
		run.bytes = 0;
		for (const { part } of run.records) {
			if (pinsPart(part)) run.unsettled += 1;
			run.bytes += partBytes(part);
		}
		if (run.phase.state === "ended")
			for (const { parts } of run.texts) for (const part of parts) run.bytes += partBytes(part);
	}
	for (const input of state.inputs.values()) {
		tallyOf(state, input.item).head = headBytes(input);
		if (input.phase.state === "turn") state.turnOf.set(input.item, input.item);
		for (const item of input.linked) state.turnOf.set(item, input.item);
	}
	for (const run of state.runs.values())
		if (run.turn !== undefined) share(tallyOf(state, run.turn), run);
	for (const item of state.inputs.keys()) place(state, item);
}

/**
 * A close releases answerability, not Call immutability. Later changes to an evicted wait use
 * normal outside-state invalidation rather than pinning an unknown outcome indefinitely.
 */
export function pinsPart(part: TurnPart): boolean {
	if (part.kind === "tool") return pins(part.status);
	if (part.kind !== "wait") return false;
	return part.phase === undefined ? pins(part.status) : part.phase.state === "open";
}
