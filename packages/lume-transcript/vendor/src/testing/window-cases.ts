import { spending } from "./agent-cases";
import { EventLog } from "./events";
import { turn, type WrittenCase } from "./written";

// Cases whose later events reach what a window leaves out of a state or cuts from a turn: a linked
// run into a turn left out, a link to a linked run cut from a held turn, and parts an ended run
// creates after a window cut it. Every reader shows the same view; a windowed one misses only what
// it lacks.

/**
 * A result linked into an earlier turn, which a reader that joined after the next turn holds
 * nothing of; a steer joins the linked run, and the run records a compaction and a metered step.
 */
export function linkedIntoEarlierTurn(): WrittenCase {
	const log = new EventLog();
	const first = log.send("Count in the background.");
	const firstAt = log.start(first);
	const called = log.tool(first, "tool/0/call-1", "count");
	log.release(first, "tool/0/call-1");
	const firstEnd = log.end(first);
	const counted = log.settle(first, "tool/0/call-1", { status: "done", value: 3, text: "3" });
	const second = log.send("Meanwhile, hello.");
	const secondAt = log.start(second);
	log.step(second, "model/0/0", ["Hello."]);
	const secondEnd = log.end(second);
	const record = `${first}/tool/0/call-1`;
	const late = log.result(record);
	const lateAt = log.startLinked(late, first, record);
	const steer = log.send("And count again.");
	log.consume(steer);
	log.compaction(late, "trim");
	const spent = spending("big", 500, 10, { usd: 0.01, complete: true });
	log.step(late, "model/0/0", ["Counted 3."], spent.step);
	const lateEnd = log.end(late, { value: { text: "Counted 3.", stop: "end" } });
	return {
		name: "a result linked into an earlier turn shows there with its steer, compaction and spend",
		events: log.events,
		expected: {
			turns: [
				turn(first, "Count in the background.", {
					startedAt: firstAt,
					endedAt: firstEnd,
					parts: [
						{
							kind: "tool",
							id: record,
							status: "done",
							yielded: true,
							tool: "count",
							input: {},
							value: 3,
							text: "3",
							startedAt: called,
							endedAt: counted,
						},
					],
					linked: [
						{
							item: late,
							call: record,
							state: "done",
							startedAt: lateAt,
							endedAt: lateEnd,
							usage: spent.usage,
							cost: spent.cost,
							measuredCompactions: { [`${late}/compaction`]: { after: 500 } },
							parts: [
								{
									kind: "input",
									id: steer,
									key: `k${steer}`,
									from: "caller",
									input: "And count again.",
								},
								{
									kind: "compaction",
									id: `${late}/compaction`,
									name: "trim",
									edit: { name: "trim", replace: [], with: [] },
								},
								{
									kind: "text",
									id: `${late}:model/0/0/0`,
									text: "Counted 3.",
									streaming: false,
									final: true,
								},
							],
						},
					],
				}),
				turn(second, "Meanwhile, hello.", {
					startedAt: secondAt,
					endedAt: secondEnd,
					parts: [
						{
							kind: "text",
							id: `${second}:model/0/0/0`,
							text: "Hello.",
							streaming: false,
							final: true,
						},
					],
				}),
			],
			usage: spent.usage,
			cost: spent.cost,
			context: { model: "big", inputTokens: 500 },
			model: { model: "big" },
		},
	};
}

/**
 * A linked run releases a Call of its own, whose result links to that linked run once a later
 * linked run stands after it, so a window of the turn's latest unit cuts the origin out.
 */
export function nestedRelease(): WrittenCase {
	const log = new EventLog();
	const first = log.send("Fan out.");
	const firstAt = log.start(first);
	const one = log.tool(first, "tool/0/call-1", "count");
	log.release(first, "tool/0/call-1");
	const two = log.tool(first, "tool/0/call-2", "count");
	log.release(first, "tool/0/call-2");
	const firstEnd = log.end(first);
	const oneDone = log.settle(first, "tool/0/call-1", { status: "done", value: 1, text: "1" });
	const r1 = `${first}/tool/0/call-1`;
	const l1 = log.result(r1);
	const l1At = log.startLinked(l1, first, r1);
	const three = log.tool(l1, "tool/0/call-1", "count");
	log.release(l1, "tool/0/call-1");
	const l1End = log.end(l1, { value: { text: "", stop: "end" } });
	const twoDone = log.settle(first, "tool/0/call-2", { status: "done", value: 2, text: "2" });
	const r2 = `${first}/tool/0/call-2`;
	const l2 = log.result(r2);
	const l2At = log.startLinked(l2, first, r2);
	log.step(l2, "model/0/0", ["Two."]);
	const l2End = log.end(l2, { value: { text: "Two.", stop: "end" } });
	const threeDone = log.settle(l1, "tool/0/call-1", { status: "done", value: 3, text: "3" });
	const r3 = `${l1}/tool/0/call-1`;
	const l3 = log.result(r3);
	const l3At = log.startLinked(l3, l1, r3);
	log.step(l3, "model/0/0", ["Three."]);
	const l3End = log.end(l3, { value: { text: "Three.", stop: "end" } });
	const tool = (id: string, value: number, startedAt: string, endedAt: string) => ({
		kind: "tool" as const,
		id,
		status: "done" as const,
		yielded: true as const,
		tool: "count",
		input: {},
		value,
		text: String(value),
		startedAt,
		endedAt,
	});
	const reply = (run: string, text: string) => ({
		kind: "text" as const,
		id: `${run}:model/0/0/0`,
		text,
		streaming: false,
		final: true,
	});
	return {
		name: "a result of a Call a linked run released shows in the turn that run shows in",
		events: log.events,
		expected: {
			turns: [
				turn(first, "Fan out.", {
					startedAt: firstAt,
					endedAt: firstEnd,
					parts: [
						tool(`${first}/tool/0/call-1`, 1, one, oneDone),
						tool(`${first}/tool/0/call-2`, 2, two, twoDone),
					],
					linked: [
						{
							item: l1,
							call: r1,
							state: "done",
							startedAt: l1At,
							endedAt: l1End,
							parts: [tool(r3, 3, three, threeDone)],
						},
						{
							item: l2,
							call: r2,
							state: "done",
							startedAt: l2At,
							endedAt: l2End,
							parts: [reply(l2, "Two.")],
						},
						{
							item: l3,
							call: r3,
							state: "done",
							startedAt: l3At,
							endedAt: l3End,
							parts: [reply(l3, "Three.")],
						},
					],
				}),
			],
		},
	};
}

/** An ended run records a compaction and opens a Call after a window held only its last part. */
export function createdAfterEnd(): WrittenCase {
	const log = new EventLog();
	const first = log.send("Read two files.");
	const startedAt = log.start(first);
	const a = log.tool(first, "tool/0/call-1", "read");
	const aDone = log.settle(first, "tool/0/call-1", { status: "done", value: "a", text: "a" });
	const b = log.tool(first, "tool/1/call-1", "read");
	const bDone = log.settle(first, "tool/1/call-1", { status: "done", value: "b", text: "b" });
	log.step(first, "model/2/0", ["Read both."]);
	const endedAt = log.end(first, { value: { text: "Read both.", stop: "end" } });
	log.compaction(first, "late");
	const noted = log.tool(first, "tool/3/call-1", "note");
	const noteDone = log.settle(first, "tool/3/call-1", { status: "done", value: "n", text: "n" });
	const tool = (id: string, name: string, value: string, start: string, end: string) => ({
		kind: "tool" as const,
		id: `${first}/${id}`,
		status: "done" as const,
		tool: name,
		input: {},
		value,
		text: value,
		startedAt: start,
		endedAt: end,
	});
	return {
		name: "a part an ended run creates stands after its last, whatever a reader held of it",
		events: log.events,
		expected: {
			turns: [
				turn(first, "Read two files.", {
					startedAt,
					endedAt,
					parts: [
						tool("tool/0/call-1", "read", "a", a, aDone),
						tool("tool/1/call-1", "read", "b", b, bDone),
						{
							kind: "text",
							id: `${first}:model/2/0/0`,
							text: "Read both.",
							streaming: false,
							final: true,
						},
						{
							kind: "compaction",
							id: `${first}/compaction`,
							name: "late",
							edit: { name: "late", replace: [], with: [] },
						},
						tool("tool/3/call-1", "note", "n", noted, noteDone),
					],
				}),
			],
		},
	};
}
