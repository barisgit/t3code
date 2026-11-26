import { degraded, isFinal, machine, next } from "@repo/fold";
import type { CallRecord, SessionEvent, WaitClosedReason, WaitInfo } from "@repo/session-model";
import { isFinished } from "../finished";
import { heldRecord, heldRun, opensCall } from "../held";
import { callMachine } from "../machines";
import { addRecord, replaceRecord } from "../parts";
import { callMoved, pins } from "../settle";
import type { TranscriptState } from "../state";
import { changed } from "../turns";
import type { WaitPart } from "../view-types";

/** The derived close is the authority; a Call outcome alone is not a wait's close. */
export const waitMachine = machine<WaitPhase["state"], WaitClosedReason>("wait", {
	open: {
		answered: "answered",
		cancelled: "closed",
		unknown: "closed",
		ended: "closed",
		expired: "closed",
	} satisfies Record<WaitClosedReason, WaitPhase["state"]>,
	answered: {},
	closed: {},
});

export type WaitPhase =
	| { readonly state: "open" }
	| { readonly state: "answered" }
	| { readonly state: "closed"; readonly reason: Exclude<WaitClosedReason, "answered"> };

/** A wait Call's recorded status and answer, independent of the lifetime of its run. */
export function waitCall(
	state: TranscriptState,
	seq: number,
	record: CallRecord,
	at: string | undefined,
): boolean {
	const run = heldRun(state, record.run);
	if (run?.turn === undefined) return false;
	const index = heldRecord(state, run, record.id, opensCall(state, seq));
	if (index === undefined) return false;
	const before = index === "new" ? undefined : run.records[index]?.part;
	if (before !== undefined && before.kind !== "wait") return false;
	const legal =
		before === undefined ||
		before.status === record.status ||
		next(callMachine, before.status, record.status) !== undefined;
	if (!legal && before !== undefined) {
		const mark = degraded(callMachine, before.status, record.status, at);
		if (isFinished(before)) run.degraded = mark;
		else if (index !== "new") replaceRecord(run, index, { ...before, degraded: mark });
		changed(state, run);
		return true;
	}
	if (before !== undefined && isFinished(before)) return false;
	const part = recordedPart(before, record, timeOf(state, seq));
	if (index === "new") addRecord(run, { seq, part });
	else replaceRecord(run, index, part);
	// An answerable wait pins its part through the separate close event, including a snapshot
	// between the Call outcome and that close. Clock waits keep the Call-status rule.
	if (before?.phase === undefined) callMoved(run, before?.status, record.status);
	changed(state, run);
	return true;
}

/** The wait event hydrates the exact Call emitted by the same entry, not a parsed key. */
export function openedWait(state: TranscriptState, seq: number, wait: WaitInfo): boolean {
	const target = state.recorded?.seq === seq ? state.recorded.call : undefined;
	if (target === undefined) return false;
	state.waits.set(wait.id, target);
	const run = heldRun(state, target.run);
	const index = run === undefined ? undefined : heldRecord(state, run, target.id, false);
	const before = typeof index === "number" ? run?.records[index]?.part : undefined;
	if (run === undefined || typeof index !== "number" || before?.kind !== "wait") return false;
	if (!pins(before.status)) run.unsettled += 1;
	replaceRecord(run, index, {
		...before,
		wait,
		phase: { state: "open" },
		...(wait.title === undefined ? {} : { title: wait.title }),
	});
	changed(state, run);
	return true;
}

/** Each close resolves one indexed part; a close never scans historical turns or waits. */
export function closedWaits(
	state: TranscriptState,
	event: Extract<SessionEvent, { readonly type: "wait-closed" }>,
): boolean {
	let updated = false;
	for (const close of event.waits) {
		const target = state.waits.get(close.id);
		if (target === undefined) continue;
		state.waits.delete(close.id);
		const run = heldRun(state, target.run);
		const index = run === undefined ? undefined : heldRecord(state, run, target.id, false);
		const before = typeof index === "number" ? run?.records[index]?.part : undefined;
		if (
			run === undefined ||
			typeof index !== "number" ||
			before?.kind !== "wait" ||
			before.phase?.state !== "open"
		)
			continue;
		const to = next(waitMachine, before.phase.state, close.reason);
		if (to === undefined) continue;
		const phase: WaitPhase =
			close.reason === "answered"
				? { state: "answered" }
				: { state: "closed", reason: close.reason };
		replaceRecord(run, index, { ...before, phase });
		run.unsettled -= 1;
		changed(state, run);
		updated = true;
	}
	return updated;
}

function timeOf(state: TranscriptState, seq: number): string | undefined {
	return state.recorded?.seq === seq && state.recorded.at !== "" ? state.recorded.at : undefined;
}

/** Preserve first times and the verbatim recorded answer, including false and null. */
function recordedPart(
	before: WaitPart | undefined,
	record: CallRecord,
	time: string | undefined,
): WaitPart {
	const startedAt = before?.startedAt ?? time;
	const endedAt = before?.endedAt ?? (isFinal(callMachine, record.status) ? time : undefined);
	return {
		...(before ?? { kind: "wait", id: record.id }),
		status: record.status,
		...(record.in === undefined ? {} : { in: record.in }),
		...(startedAt === undefined ? {} : { startedAt }),
		...(endedAt === undefined ? {} : { endedAt }),
		...(record.status === "done" && record.value !== undefined ? { answer: record.value } : {}),
	};
}
