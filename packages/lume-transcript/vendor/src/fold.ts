import type { Failure, Json } from "@repo/data";
import { type Degraded, degraded, type Fold, isFinal, type Machine, next } from "@repo/fold";
import {
	AGENT_DELIVERY,
	AGENT_OWNER,
	AGENT_STEER,
	type CallRecord,
	deliveryOf,
	type Entry,
	type SessionEvent,
	StreamedTextReader,
	steerOf,
} from "@repo/session-model";
import { withOutput } from "./bound";
import { presentInput, presentOutcome, sentPresentation, steerPart } from "./facts/input";
import { agentEntry, compactResult, noticeEntry, recordedModelStep } from "./facts/recorded";
import { endThinking, readReasoning } from "./facts/thinking";
import { closedWaits, openedWait, waitCall } from "./facts/waits";
import { isFinished } from "./finished";
import { heldRecord, heldRun, heldTurn, opensCall } from "./held";
import {
	callMachine,
	type InputEvent,
	inputMachine,
	type Outcome,
	type RunEvent,
	runMachine,
} from "./machines";
import { addRecord, emptyShown, endTexts, replaceRecord, takeTexts } from "./parts";
import { loadTranscript, saveTranscript } from "./save";
import { callMoved, pins, settle } from "./settle";
import { emptyTranscript, type InputRecord, type RunRecord, type TranscriptState } from "./state";
import { changed, showChanges } from "./turns";
import type { ToolPart } from "./view-types";
import { pageTranscript, windowTranscript } from "./window/window";

/** Raise when saved state changes meaning: older snapshots fold again from the start. */
export const TRANSCRIPT_VERSION = 31;

/**
 * Folds one Session's `events()` into its turns. It requires the events in the order they arrived,
 * each exactly once, as `StreamedTextReader` does; a reader that resumes with
 * `events({ after: cursor })` continues the same fold. Each event costs no more for a long Session
 * than for a short one. It reads what the kernel puts on its events, the run of an entry and of a
 * Call included, and never parses a key.
 */
export const transcript: Fold<TranscriptState, SessionEvent> = {
	name: "transcript",
	version: TRANSCRIPT_VERSION,
	initial: emptyTranscript,
	step(state, event) {
		state.missed = false;
		// Any event can move a run's text: a live batch waits for a later recorded event.
		let changed = false;
		for (const run of state.reading.values())
			if (run.stream?.read(event) === true && takeTexts(run, run.stream))
				changed = touch(state, run) || changed;
		changed = apply(state, event) || changed;
		settle(state);
		showChanges(state);
		if (state.missed) state.outside += 1;
		if (changed) state.version += 1;
		return changed;
	},
	position: (event) => ("cursor" in event ? event.cursor : undefined),
	save: saveTranscript,
	load: loadTranscript,
	window: windowTranscript,
	page: pageTranscript,
	outside: (state) => state.outside,
};

/** What the event says beyond the text; returns whether it changed the state. */
function apply(state: TranscriptState, event: SessionEvent): boolean {
	const at = "cursor" in event ? event.cursor : undefined;
	switch (event.type) {
		case "status":
			state.status = event.status;
			return true;
		case "inbox": {
			const { item } = event;
			if ((item.kind !== "input" && item.kind !== "compact") || state.inputs.has(item.id))
				return false;
			const { id, key, from } = item;
			const admitted: InputRecord = {
				item: id,
				key,
				from,
				kind: item.kind,
				input: item.kind === "input" ? item.input : null,
				...(item.kind === "input" ? { delivery: item.delivery, ...sentPresentation(item) } : {}),
				position: event.seq,
				phase: { state: "pending" },
				linked: [],
			};
			state.inputs.set(id, admitted);
			return touchInput(state, admitted);
		}
		case "entry": {
			return recordedEntry(state, event, at);
		}
		case "call":
			return recordedCall(state, event, at);
		case "wait":
			return openedWait(state, event.seq, event.wait);
		case "wait-closed":
			return closedWaits(state, event);
		case "reasoning":
			return readReasoning(state, event);
		case "call-output":
			return outputGrew(state, event.item, event.call, event.bytes);
		case "caught-up": {
			// A new subscription does not replay live reasoning. Do not join its suffix to a
			// possibly noncontiguous prefix left from the previous subscription.
			let cleared = false;
			for (const run of state.reading.values()) cleared = endThinking(state, run) || cleared;
			return cleared;
		}
		// Live text reaches the run's reader in `step`; Calls are read from their records, and steps
		// from their recorded entries.
		case "text":
		case "child":
		case "boundary":
		case "continued":
		case "fallback":
		case "retry":
		case "round":
		case "steered":
		case "step":
		case "tool-start":
		case "tool-end":
			return false;
	}
}

function recordedEntry(
	state: TranscriptState,
	event: Extract<SessionEvent, { type: "entry" }>,
	at: string | undefined,
): boolean {
	const { kind, owner } = event.entry;
	const opens = owner === "kernel" && (kind === "call.intent" || kind === "wait");
	state.recorded = { seq: event.seq, at: event.entry.at, ...(opens ? { opens } : {}) };
	if (owner === "kernel") return entry(state, event, at);
	if (owner === "archive" && kind === "tool.outcome")
		return presentOutcome(state, event.entry.data);
	if (owner === "archive" && kind === "input.presentation")
		return presentInput(state, event.entry.data);
	if (kind === "session.reference") return reference(state, event.entry.data);
	const steered = steer(state, event.entry, event.run, event.seq);
	const linked = unlinkedOpening(state, event.entry, event.run);
	const part =
		agentEntry(state, event.entry, event.run, event.seq) ||
		noticeEntry(state, event.entry, event.run, event.seq);
	return part || steered || linked;
}

/** A Call's record, by its kind. */
function recordedCall(
	state: TranscriptState,
	event: Extract<SessionEvent, { readonly type: "call" }>,
	at: string | undefined,
): boolean {
	const { call: record } = event;
	if (state.recorded?.seq === event.seq) state.recorded.call = { run: record.run, id: record.id };
	switch (record.kind) {
		case "callback": {
			const run = isFinal(callMachine, record.status) ? state.reading.get(record.run) : undefined;
			const ended = run !== undefined && endThinking(state, run, record.local);
			return recordedModelStep(state, record, event.seq) || ended;
		}
		case "wait":
			return waitCall(state, event.seq, record, at);
		case "session":
			return sessionCall(state, record);
		case "tool":
			return call(state, event.seq, record, at);
		case "report":
			return false;
	}
}

/** The kernel records a transcript reads: runs, their outcomes, and inputs taken or withdrawn. */
function entry(
	state: TranscriptState,
	event: Extract<SessionEvent, { readonly type: "entry" }>,
	at: string | undefined,
): boolean {
	const { entry: recorded, run } = event;
	const item = typeof recorded.data === "string" ? recorded.data : undefined;
	const time = timeOf(state, event.seq);
	switch (recorded.kind) {
		case "run.start":
			return run !== undefined && start(state, run, at, time);
		case "run.link":
			return run !== undefined && link(state, run, recorded.data);
		case "run.waiting":
			return moveRun(state, run, "wait", at);
		case "run.yield":
			return moveRun(state, run, "yield", at);
		case "run.held":
			return moveRun(state, run, "hold", at);
		case "run.resume":
			return moveRun(state, run, "resume", at);
		case "run.end":
			return end(state, run, at, time);
		case "output":
			return output(state, run, recorded.data, at);
		case "inbox.consume":
			return item !== undefined && consume(state, item, event.seq, at);
		case "inbox.withdraw":
			return moveInput(state, state.inputs.get(item ?? ""), "withdraw", at);
		case "partial":
			// A held run's reader reads its text; one the state lacks misses it.
			heldRun(state, run);
			return false;
		default:
			return false;
	}
}

/** A run starts under `item`: an input's opens its turn; a late result's waits for its link. */
function start(
	state: TranscriptState,
	item: string,
	at: string | undefined,
	time: string | undefined,
): boolean {
	state.current = item;
	if (state.runs.has(item)) return false;
	const run: RunRecord = {
		item,
		phase: { state: "open" },
		...(time === undefined ? {} : { startedAt: time }),
		records: [],
		byId: new Map(),
		texts: [],
		slots: new Map(),
		assistantParts: new Map(),
		shown: emptyShown(),
		unsettled: 0,
		bytes: 0,
	};
	state.runs.set(item, run);
	const input = state.inputs.get(item);
	if (input === undefined || !moveInput(state, input, "start", at)) return false;
	if (input.phase.state === "turn") show(state, run, item);
	return true;
}

/**
 * A late result's run links to the run that released its Call, and shows in that run's turn,
 * found through `turnOf` even when a window left the origin run out. A run linking to a turn the
 * state does not hold stands in that turn too, so the state drops it and misses what it records.
 */
function link(state: TranscriptState, item: string, data: Json): boolean {
	const { item: origin, call } = (data ?? {}) as {
		readonly item?: unknown;
		readonly call?: unknown;
	};
	const run = heldRun(state, item);
	if (run === undefined || typeof origin !== "string" || typeof call !== "string") return false;
	// A held origin that shows in no turn gives the run none, in every reader alike.
	const from = state.runs.get(origin);
	if (from !== undefined && from.turn === undefined) return false;
	const turn = heldTurn(state, origin);
	if (turn === undefined) {
		state.runs.delete(item);
		return false;
	}
	run.link = call;
	run.linkedAt = turn.linked.length;
	turn.linked.push(item);
	show(state, run, turn.item);
	return true;
}

/** Shows `run` in the turn of `turn`, reading its text from now on. */
function show(state: TranscriptState, run: RunRecord, turn: string): void {
	run.turn = turn;
	state.turnOf.set(run.item, turn);
	run.stream = new StreamedTextReader(run.item);
	state.reading.set(run.item, run);
	touch(state, run);
}

/** A run ends: its texts are final, and its reader goes. */
function end(
	state: TranscriptState,
	item: string | undefined,
	at: string | undefined,
	time: string | undefined,
): boolean {
	if (state.current === item) delete state.current;
	const run = heldRun(state, item);
	if (run === undefined) return false;
	const changed = moveRun(state, item, "end", at);
	if (run.phase.state === "ended" && run.endedAt === undefined && time !== undefined)
		run.endedAt = time;
	if (run.phase.state !== "ended" || run.stream === undefined) return changed;
	delete run.stream;
	state.reading.delete(run.item);
	endTexts(run);
	return true;
}

/** An `output` envelope, `{ value }` or `{ failure }`, gives the ended run its outcome. */
function output(
	state: TranscriptState,
	item: string | undefined,
	envelope: Json,
	at: string | undefined,
): boolean {
	const run = heldRun(state, item);
	if (run === undefined) return false;
	if (state.inputs.get(run.item)?.kind === "compact") {
		const result = compactResult(envelope);
		if (result !== undefined) run.compaction = result;
	}
	const outcome = outcomeOf(envelope);
	if (!move(run, runMachine, run.phase.state, "output", at)) return touch(state, run);
	run.phase = { state: "ended", outcome };
	return touch(state, run);
}

/**
 * An input consumed: by its own run, which keeps it its turn, or by the run going now, which it
 * joins as a steer placed where it was consumed. The input is held, as every pending one is; the
 * run it joins may not be, and then the steer's part is a miss.
 */
function consume(
	state: TranscriptState,
	item: string,
	seq: number,
	at: string | undefined,
): boolean {
	const input = state.inputs.get(item);
	if (input === undefined) return false;
	if (state.current === item) return moveInput(state, input, "consume", at);
	if (state.current === undefined) return false;
	if (!move(input, inputMachine, input.phase.state, "join", at)) return touchInput(state, input);
	input.phase = { state: "steered", into: state.current };
	touchInput(state, input);
	const into = heldRun(state, state.current);
	if (into === undefined) return true;
	// A steer the run recorded where it joined stands there already.
	if (into.byId.has(item)) return touch(state, into);
	steerPart(state, into, item, seq);
	return true;
}

/**
 * A steer the agent Session recorded where its boundary joined it: its part stands there, in inbox
 * order with the deliveries joined beside it, though its `inbox.consume` follows them all.
 */
function steer(state: TranscriptState, recorded: Entry, item: string | undefined, seq: number) {
	if (recorded.owner !== AGENT_OWNER || recorded.kind !== AGENT_STEER) return false;
	const joined = steerOf(recorded.data);
	const into = heldRun(state, item);
	if (joined === undefined || into === undefined) return false;
	steerPart(state, into, joined.item, seq);
	return true;
}

/**
 * A late result's run that no release linked (a Call handed off to the Session records none) is
 * linked by its opening delivery to the run its Call was made in, so it shows in that run's turn.
 */
function unlinkedOpening(state: TranscriptState, recorded: Entry, item: string | undefined) {
	if (recorded.owner !== AGENT_OWNER || recorded.kind !== AGENT_DELIVERY) return false;
	const delivery = deliveryOf(recorded.data);
	const run = heldRun(state, item);
	if (delivery?.run === undefined || delivery.item !== item || run === undefined) return false;
	if (run.turn !== undefined || run.link !== undefined) return false;
	return link(state, run.item, { item: delivery.run, call: delivery.record });
}

/**
 * A tool or wait Call's record: it enters its run's records at the record its opening entry gives,
 * and moves along the Call machine, taking its times from the entries its records derive from. A finished part takes
 * nothing more: a record it could not take marks its run degraded.
 */
function call(
	state: TranscriptState,
	seq: number,
	record: CallRecord,
	at: string | undefined,
): boolean {
	const run = heldRun(state, record.run);
	if (run?.turn === undefined) return false;
	const time = timeOf(state, seq);
	const index = heldRecord(state, run, record.id, opensCall(state, seq));
	if (index === undefined) return false;
	if (index === "new") {
		addRecord(run, { seq, part: callPart(undefined, record, time) });
		callMoved(run, undefined, record.status);
		return touch(state, run);
	}
	const before = run.records[index]?.part as ToolPart;
	const legal =
		record.status === before.status ||
		next(callMachine, before.status, record.status) !== undefined;
	const marked = legal ? undefined : degraded(callMachine, before.status, record.status, at);
	if (isFinished(before)) {
		if (marked === undefined) return false;
		run.degraded = marked;
		return touch(state, run);
	}
	replaceRecord(
		run,
		index,
		marked === undefined ? callPart(before, record, time) : { ...before, degraded: marked },
	);
	if (marked === undefined) callMoved(run, before.status, record.status);
	return touch(state, run);
}

/**
 * The output of the running tool Call `id` of the run of `item` grew to `bytes`: its part takes the
 * size, never the output, which a reader reads. A running Call pins its turn, which a window holds
 * whole, so a run the state lacks is no miss: the event is live and nothing replays it.
 */
function outputGrew(state: TranscriptState, item: string, id: string, bytes: number): boolean {
	const run = state.runs.get(item);
	const index = run?.byId.get(id);
	const part = index === undefined ? undefined : run?.records[index]?.part;
	if (run === undefined || index === undefined || part?.kind !== "tool") return false;
	if (!pins(part.status) || bytes <= (part.outputBytes ?? 0)) return false;
	replaceRecord(run, index, { ...part, outputBytes: bytes });
	return touch(state, run);
}

/** An application may point at a child long after settlement. Only a kernel birth sets children. */
function reference(state: TranscriptState, data: Json) {
	if (!data || typeof data !== "object" || Array.isArray(data) || !("v" in data) || data.v !== 1)
		return false;
	const { parent, child, run: item, call } = data as Record<string, Json>;
	if (
		typeof parent !== "string" ||
		!parent ||
		typeof child !== "string" ||
		!child ||
		typeof item !== "string" ||
		!item ||
		typeof call !== "string" ||
		!call
	)
		return false;
	const run = heldRun(state, item);
	if (!run) return false;
	const index = heldRecord(state, run, call, false);
	if (typeof index !== "number") return false;
	const part = run.records[index]?.part;
	if (
		part?.kind !== "tool" ||
		part.references?.some((ref) => ref.parent === parent && ref.child === child)
	)
		return false;
	replaceRecord(run, index, {
		...part,
		references: [...(part.references ?? []), { parent, child }],
	});
	return touch(state, run);
}

/**
 * A child its `session` Call's own birth made (`born`, kept whether or not the child still exists),
 * added once to the tool part of the Call that `session` Call was made in. Any tool's Calls count
 * alike: the part names no tool. A claim, a refused birth, a birth a fork inherited and one outside
 * a tool part (a workflow's own) change nothing.
 */
function sessionCall(state: TranscriptState, record: CallRecord): boolean {
	const { child, in: outer } = record;
	if (record.born !== true || child === undefined || outer === undefined) return false;
	const run = heldRun(state, record.run);
	const index = run?.byId.get(outer);
	if (run === undefined || index === undefined) return false;
	const part = run.records[index]?.part;
	if (part?.kind !== "tool" || part.children?.includes(child) === true) return false;
	replaceRecord(run, index, { ...part, children: [...(part.children ?? []), child] });
	return touch(state, run);
}

/**
 * The part of a tool Call, `before` with what `record` holds: it started at its first
 * record's time and ended at the first record of a final status. A tool's value and model text
 * are bounded (`withOutput`).
 */
function callPart(
	before: ToolPart | undefined,
	record: CallRecord,
	time: string | undefined,
): ToolPart {
	const startedAt = before === undefined ? time : before.startedAt;
	const endedAt = before?.endedAt ?? (isFinal(callMachine, record.status) ? time : undefined);
	const times = {
		...(startedAt === undefined ? {} : { startedAt }),
		...(endedAt === undefined ? {} : { endedAt }),
	};

	const { status, tool, input, value, text, failure, media } = record;
	const { outputBytes, ...kept }: ToolPart = before ?? { kind: "tool", id: record.id, status };
	const part: ToolPart = {
		...kept,
		...(outputBytes === undefined || isFinal(callMachine, status) ? {} : { outputBytes }),
		status,
		...(record.yielded ? { yielded: true as const } : {}),
		...(record.detached ? { detached: true as const } : {}),
		...times,
		...(tool === undefined ? {} : { tool }),
		...(input === undefined ? {} : { input }),
		...(failure === undefined ? {} : { failure }),
		...(media === undefined ? {} : { media }),
	};
	return withOutput(part, value, text);
}

/** The time of the entry at `seq`, when it is the latest read: the entry an event derives from. */
function timeOf(state: TranscriptState, seq: number): string | undefined {
	const { recorded } = state;
	return recorded?.seq === seq && recorded.at !== "" ? recorded.at : undefined;
}

/** Moves the input along its machine; an illegal event marks it degraded. */
function moveInput(
	state: TranscriptState,
	input: InputRecord | undefined,
	event: Exclude<InputEvent, "join">,
	at: string | undefined,
): boolean {
	if (input === undefined) return false;
	const to = move(input, inputMachine, input.phase.state, event, at);
	if (to === undefined) return touchInput(state, input);
	// Only `join` moves an input to `steered`, with the run it joins.
	if (to === input.phase.state || to === "steered") return false;
	input.phase = { state: to };
	return touchInput(state, input);
}

/** Moves the run of `item` along its machine; an illegal event marks it degraded. */
function moveRun(
	state: TranscriptState,
	item: string | undefined,
	event: Exclude<RunEvent, "output">,
	at: string | undefined,
): boolean {
	const run = heldRun(state, item);
	if (run === undefined) return false;
	// A held, resumed or ended run's open streams are over: their Calls run again or never record.
	const ended = event !== "wait" && event !== "yield" && endThinking(state, run);
	const to = move(run, runMachine, run.phase.state, event, at);
	if (to === undefined) return touch(state, run) || ended;
	if (to === run.phase.state) return ended;
	run.phase = { state: to };
	return touch(state, run);
}

/**
 * Where `event` moves a holder in state `from`, or undefined after marking the holder degraded:
 * it keeps the state it was in.
 */
function move<S extends string, E extends string>(
	holder: { degraded?: Degraded },
	declared: Machine<S, E>,
	from: S,
	event: E,
	at: string | undefined,
): S | undefined {
	const to = next(declared, from, event);
	if (to === undefined) holder.degraded = degraded(declared, from, event, at);
	return to;
}

/** Marks the run, and so the turn showing it, changed; always true, for a change flag. */
function touch(state: TranscriptState, run: RunRecord): true {
	changed(state, run);
	return true;
}

function touchInput(state: TranscriptState, input: InputRecord): true {
	changed(state, input);
	return true;
}

/**
 * The outcome an `output` envelope reports: failed with its own failure, or with the failure and
 * stop of a turn that stopped short of an answer; else done.
 */
function outcomeOf(envelope: Json): Outcome {
	const { failure, value } = (envelope ?? {}) as { failure?: Failure; value?: unknown };
	if (failure !== undefined) return { state: "failed", failure };
	const turn = value as { readonly stop?: unknown; readonly failure?: Failure } | null | undefined;
	const stop = turn?.stop;
	const short = stop === "failed" || stop === "aborted" || stop === "limit";
	return short && turn?.failure !== undefined
		? { state: "failed", failure: turn.failure, stop }
		: { state: "done" };
}
