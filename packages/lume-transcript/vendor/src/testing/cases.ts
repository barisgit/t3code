import { PersistentList } from "../list";
import {
	compacted,
	deliveryThenSwitch,
	handedOffDelivery,
	joinedDelivery,
	measuredCompaction,
	spentAndSwitched,
	switchThenDelivery,
} from "./agent-cases";
import { outputsOverTheBound } from "./bound-cases";
import { EventLog } from "./events";
import { pendingDelivery, recordedReasoning } from "./reasoning-cases";
import { createdAfterEnd, linkedIntoEarlierTurn, nestedRelease } from "./window-cases";
import { type TranscriptCase, turn, type WrittenCase } from "./written";

export type { TranscriptCase } from "./written";

// The transcript's shared fixture: event sequences as a live reader receives them, each with the
// view every reader must end on. Each sequence ends where nothing live is outstanding, so a reader
// that read it live, one that joined late, one that resumed after any cursor and one that carried
// on from a snapshot all show `expected`. Cases come from the defects the transcript had.

const READ = { version: 2, path: "notes.txt", startLine: 1, lines: 1, totalLines: 1 };
const REPLY = "It says: The release ships on Friday.";

function liveTurn(): WrittenCase {
	const log = new EventLog();
	const item = log.send("When does it ship?");
	const startedAt = log.start(item);
	log.status("running");
	log.step(item, "model/0/0", []);
	const called = log.tool(item, "tool/0/call-1", "read", { path: "notes.txt" });
	const read = log.settle(item, "tool/0/call-1", {
		status: "done",
		value: READ,
		text: "Friday.\n",
	});
	log.step(item, "model/1/0", ["It says:", " The release ships on Friday."]);
	const endedAt = log.end(item, { value: { text: REPLY } });
	log.status("idle");
	return {
		name: "a turn shows its input, the read call with its result and the streamed reply, each timed",
		events: log.events,
		expected: {
			turns: [
				turn("1", "When does it ship?", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "tool",
							id: "1/tool/0/call-1",
							tool: "read",
							status: "done",
							input: { path: "notes.txt" },
							value: READ,
							text: "Friday.\n",
							startedAt: called,
							endedAt: read,
						},
						{ kind: "text", id: "1:model/1/0/0", text: REPLY, streaming: false, final: true },
					],
				}),
			],
		},
	};
}

function linkedRun(): WrittenCase {
	const log = new EventLog();
	const call = "tool/0/call-1";
	const item = log.send("Count in the background.");
	const startedAt = log.start(item);
	const called = log.tool(item, call, "count");
	log.release(item, call);
	log.step(item, "model/1/0", ["Counting in the background."]);
	const endedAt = log.end(item);
	const ended = log.events.length;
	const counted = log.settle(item, call, { status: "done", value: 3, text: "3" });
	const result = log.result(`${item}/${call}`);
	const linkedAt = log.startLinked(result, item, `${item}/${call}`);
	// The linked run's own delivery is its opening, its first part, which heads it.
	log.delivery(result, result, "input");
	const linked = log.events.length;
	log.step(result, "model/0/0", ["The count is 3."], { reasoning: "Use the returned count." });
	const linkedEnd = log.end(result, { value: { text: "The count is 3.", stop: "end" } });
	return {
		name: "a linked run's reply is its own, and the turn keeps its own outcome",
		guards: ["70e04f7909"],
		events: log.events,
		expected: {
			turns: [
				turn("1", "Count in the background.", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "tool",
							id: "1/tool/0/call-1",
							tool: "count",
							status: "done",
							yielded: true,
							input: {},
							value: 3,
							text: "3",
							startedAt: called,
							endedAt: counted,
						},
						{
							kind: "text",
							id: "1:model/1/0/0",
							text: "Counting in the background.",
							streaming: false,
							final: true,
						},
					],
					linked: [
						{
							item: result,
							call: "1/tool/0/call-1",
							state: "done",
							startedAt: linkedAt,
							endedAt: linkedEnd,
							parts: [
								{
									kind: "delivery",
									id: result,
									call: "call-1",
									tool: "count",
									record: `result/${result}`,
									of: "tool",
									text: "3",
								},
								{
									kind: "text",
									id: `${result}:model/0/0/0`,
									text: "The count is 3.",
									streaming: false,
									final: true,
								},
								{
									kind: "reasoning",
									id: `${result}:model/0/0/0:reasoning:0`,
									text: "Use the returned count.",
								},
							],
						},
					],
				}),
			],
		},
		checkpoints: [
			{ after: ended, states: ["done"] },
			{ after: linked, states: ["done"] },
		],
	};
}

function steerAndWithdraw(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Read the notes.");
	const startedAt = log.start(item);
	log.step(item, "model/0/0", ["Reading."]);
	const steer = log.send("also check the date", { delivery: "steer" });
	const queued = log.send("then summarize");
	log.consume(steer);
	log.withdraw(queued);
	log.step(item, "model/1/0", ["Checked."]);
	const endedAt = log.end(item);
	return {
		name: "a steer joins the run that consumed it, and a withdrawn input leaves the view",
		guards: ["70e04f7909", "24da9b2bae"],
		events: log.events,
		expected: {
			turns: [
				turn("1", "Read the notes.", {
					startedAt,
					endedAt,
					parts: [
						{ kind: "text", id: "1:model/0/0/0", text: "Reading.", streaming: false, final: true },
						{
							kind: "input",
							id: steer,
							key: `k${steer}`,
							from: "caller",
							input: "also check the date",
						},
						{ kind: "text", id: "1:model/1/0/0", text: "Checked.", streaming: false, final: true },
					],
				}),
			],
		},
	};
}

function resumed(): WrittenCase {
	// A wrap's two streams: stream 1's live batch goes out first, stream 0's partial is recorded
	// first. A live reader lists stream 1 first until the resume orders both by the log.
	const log = new EventLog();
	const item = log.send("Go.");
	const startedAt = log.start(item);
	log.stepIntent(item, "model/0/0");
	log.text(item, "model/0/0", 1, "B");
	log.batch(item, "model/0/0", 0, "A", false);
	log.batch(item, "model/0/0", 1, "B", false);
	log.stepDone(item, "model/0/0", "A", 0);
	log.mark("run.resume", item);
	const called = log.tool(item, "tool/0/call-1", "read");
	const read = log.settle(item, "tool/0/call-1", { status: "done", value: READ });
	log.step(item, "model/1/0", ["Done."]);
	const endedAt = log.end(item);
	return {
		name: "after a run.resume a reader that read on orders the parts as a fresh reader does",
		guards: ["1759daf744", "1542eb5fc1"],
		events: log.events,
		expected: {
			turns: [
				turn("1", "Go.", {
					startedAt,
					endedAt,
					parts: [
						{ kind: "text", id: "1:model/0/0/0", text: "A", streaming: false, final: true },
						{ kind: "text", id: "1:model/0/0/1", text: "B", streaming: false, final: true },
						{
							kind: "tool",
							id: "1/tool/0/call-1",
							tool: "read",
							status: "done",
							input: {},
							value: READ,
							startedAt: called,
							endedAt: read,
						},
						{ kind: "text", id: "1:model/1/0/0", text: "Done.", streaming: false, final: true },
					],
				}),
			],
		},
	};
}

function repeatedCallId(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Read it twice.");
	const startedAt = log.start(item);
	const times: { startedAt: string; endedAt: string }[] = [];
	for (const round of [0, 1]) {
		const called = log.tool(item, `tool/${round}/call-1`, "read");
		const read = log.settle(item, `tool/${round}/call-1`, { status: "done", value: round });
		times.push({ startedAt: called, endedAt: read });
	}
	const endedAt = log.end(item);
	const part = (round: number) =>
		({
			kind: "tool",
			id: `1/tool/${round}/call-1`,
			tool: "read",
			status: "done",
			input: {},
			value: round,
			...times[round],
		}) as const;
	return {
		name: "a call id the model repeats in a later round is a Call of its own",
		guards: ["1542eb5fc1"],
		events: log.events,
		expected: {
			turns: [turn("1", "Read it twice.", { startedAt, endedAt, parts: [part(0), part(1)] })],
		},
	};
}

function failedAsData(): WrittenCase {
	const log = new EventLog();
	const failure = {
		kind: "provider",
		message: "the model is unavailable",
		retryable: false,
	} as const;
	const item = log.send("Hello?");
	const startedAt = log.start(item);
	const endedAt = log.end(item, { value: { text: "", stop: "failed", failure } });
	return {
		name: "a turn that failed as data shows its failure",
		guards: ["70e04f7909"],
		events: log.events,
		expected: {
			turns: [
				turn("1", "Hello?", { state: "failed", failure, stop: "failed", startedAt, endedAt }),
			],
		},
	};
}

function heldThenResumed(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Wait, then tell me.");
	const startedAt = log.start(item);
	const called = log.tool(item, "tool/0/call-1", "wait");
	log.mark("run.yield", item);
	log.mark("run.held", item);
	const held = log.events.length;
	log.mark("run.resume", item);
	const opened = log.settle(item, "tool/0/call-1", { status: "done", value: "the gate opened" });
	const endedAt = log.end(item);
	return {
		name: "a held run shows held until it resumes",
		guards: ["24da9b2bae"],
		events: log.events,
		expected: {
			turns: [
				turn("1", "Wait, then tell me.", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "tool",
							id: "1/tool/0/call-1",
							tool: "wait",
							status: "done",
							input: {},
							value: "the gate opened",
							startedAt: called,
							endedAt: opened,
						},
					],
				}),
			],
		},
		checkpoints: [{ after: held, states: ["held"] }],
	};
}

function illegal(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Read.");
	const startedAt = log.start(item);
	const called = log.tool(item, "tool/0/call-1", "read");
	const read = log.settle(item, "tool/0/call-1", { status: "done", value: READ });
	const misrecorded = log.misrecord(item, "tool/0/call-1", "running");
	log.withdraw(item);
	const withdrawn = log.cursor;
	const endedAt = log.end(item);
	return {
		name: "an illegal transition keeps the last valid state, marked degraded",
		events: log.events,
		expected: {
			turns: [
				turn("1", "Read.", {
					startedAt,
					endedAt,
					degraded: { machine: "input", state: "turn", event: "withdraw", at: withdrawn },
					parts: [
						{
							kind: "tool",
							id: "1/tool/0/call-1",
							tool: "read",
							status: "done",
							input: {},
							value: READ,
							startedAt: called,
							endedAt: read,
							degraded: { machine: "call", state: "done", event: "running", at: misrecorded },
						},
					],
				}),
			],
		},
	};
}

function callIdNotKey(): WrittenCase {
	const log = new EventLog({ callId: (key) => `call:${key}` });
	const item = log.send("Approve, then read.");
	const startedAt = log.start(item);
	const asked = log.wait(item, "wait/approve", "Approve the read?");
	const answered = log.settle(item, "wait/approve", { status: "done", value: true });
	const called = log.tool(item, "tool/0/call-1", "read");
	const read = log.settle(item, "tool/0/call-1", { status: "done", value: 1, text: "one" });
	const endedAt = log.end(item);
	return {
		name: "a Call whose id is not its key is one part, under its id, to every reader",
		events: log.events,
		expected: {
			turns: [
				turn("1", "Approve, then read.", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "wait",
							id: "call:1/wait/approve",
							status: "done",
							title: "Approve the read?",
							wait: {
								id: "s#4",
								key: "wait/approve",
								session: "s",
								title: "Approve the read?",
								schema: {},
								since: asked,
							},
							phase: { state: "answered" },
							answer: true,
							startedAt: asked,
							endedAt: answered,
						},
						{
							kind: "tool",
							id: "call:1/tool/0/call-1",
							tool: "read",
							status: "done",
							input: {},
							value: 1,
							text: "one",
							startedAt: called,
							endedAt: read,
						},
					],
				}),
			],
		},
	};
}

function waitedOn(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Deploy it.");
	const startedAt = log.start(item);
	const asked = log.wait(item, "wait/approve", "Approve the deploy?");
	log.mark("run.waiting", item);
	const waiting = log.events.length;
	const answered = log.settle(item, "wait/approve", { status: "done", value: true });
	log.step(item, "model/0/0", ["Deployed."]);
	const endedAt = log.end(item);
	return {
		name: "a wait shows what it waits for and when it opened, and its turn's time spans it",
		guards: ["00a2a21a3d"],
		events: log.events,
		expected: {
			turns: [
				turn("1", "Deploy it.", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "wait",
							id: "1/wait/approve",
							status: "done",
							title: "Approve the deploy?",
							wait: {
								id: "s#4",
								key: "wait/approve",
								session: "s",
								title: "Approve the deploy?",
								schema: {},
								since: asked,
							},
							phase: { state: "answered" },
							answer: true,
							startedAt: asked,
							endedAt: answered,
						},
						{ kind: "text", id: "1:model/0/0/0", text: "Deployed.", streaming: false, final: true },
					],
				}),
			],
		},
		checkpoints: [{ after: waiting, states: ["running"] }],
	};
}

function optimisticSend(): WrittenCase {
	const log = new EventLog();
	log.send("Summarize notes.txt.", { key: "draft-1", from: "person:ana" });
	return {
		name: "a pending turn names the key and sender it was sent with",
		events: log.events,
		expected: {
			turns: [
				{
					...turn("1", "Summarize notes.txt.", { state: "pending" }),
					key: "draft-1",
					from: "person:ana",
				},
			],
		},
	};
}

export const transcriptCases: readonly TranscriptCase[] = [
	recordedReasoning(),
	pendingDelivery(),
	liveTurn(),
	linkedRun(),
	steerAndWithdraw(),
	resumed(),
	repeatedCallId(),
	callIdNotKey(),
	failedAsData(),
	heldThenResumed(),
	illegal(),
	waitedOn(),
	spentAndSwitched(),
	compacted(),
	measuredCompaction(),
	joinedDelivery(),
	handedOffDelivery(),
	handedOffDelivery(true),
	deliveryThenSwitch(),
	switchThenDelivery(),
	optimisticSend(),
	outputsOverTheBound(),
	linkedIntoEarlierTurn(),
	nestedRelease(),
	createdAfterEnd(),
].map(({ expected, ...each }) => ({
	...each,
	expected: { ...expected, turns: PersistentList.from(expected.turns) },
}));
