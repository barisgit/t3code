import type { Cost, JsonObject, Usage } from "@repo/data";
import type { TurnView } from "../view-types";
import { EventLog } from "./events";
import { turn, type WrittenCase } from "./written";

// Cases of what runs spent, switched and compacted beside their parts.

/** A recorded Step's fields with what it used and cost: `input` tokens in, `output` out. */
export function spending(model: string, input: number, output: number, cost: Cost, stop = "end") {
	const usage: Usage = {
		inputTokens: input,
		outputTokens: output,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
	};
	const timing = { startedAt: "", endedAt: "", elapsedMs: 0 };
	return { usage, cost, step: { stop, meta: { model, usage, cost, timing } } };
}

export function spentAndSwitched(): WrittenCase {
	const log = new EventLog();
	const first = log.send("Use the big model.");
	const firstAt = log.start(first);
	// The selection a switch records beside its request is not part of what it switched.
	log.switch(first, { model: "big", resolved: { v: 1, model: "big" } });
	const opened = spending("big", 1_000, 50, { usd: 0.01, complete: true });
	log.step(first, "model/0/0", ["Reading."], opened.step);
	const called = log.tool(first, "tool/0/call-1", "read");
	const read = log.settle(first, "tool/0/call-1", { status: "done", value: "ok", text: "ok" });
	const answered = spending("big", 1_200, 20, { usd: 0.02, complete: false });
	log.step(first, "model/1/0", ["Done."], answered.step);
	const firstEnd = log.end(first);
	const second = log.send("Review it.");
	const secondAt = log.start(second);
	log.switch(second, { agent: "reviewer" });
	const stopped = spending("small", 300, 0, { usd: 0.001, complete: true }, "aborted");
	log.step(second, "model/0/0", [], stopped.step);
	const secondEnd = log.end(second);
	const plus = (a: Usage, b: Usage): Usage => ({
		...a,
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
	});
	const firstUsage = plus(opened.usage, answered.usage);
	const firstCost = { usd: 0.01 + 0.02, complete: false };
	const selection: JsonObject = { agent: "reviewer" };
	return {
		name: "runs sum their steps' usage and cost, and switches stand where they were recorded",
		events: log.events,
		expected: {
			turns: [
				turn(first, "Use the big model.", {
					startedAt: firstAt,
					endedAt: firstEnd,
					usage: firstUsage,
					cost: firstCost,
					parts: [
						{ kind: "switch", id: `${first}/switch`, fields: { model: "big" } },
						{
							kind: "text",
							id: `${first}:model/0/0/0`,
							text: "Reading.",
							streaming: false,
							final: true,
						},
						{
							kind: "tool",
							id: `${first}/tool/0/call-1`,
							tool: "read",
							status: "done",
							input: {},
							value: "ok",
							text: "ok",
							startedAt: called,
							endedAt: read,
						},
						{
							kind: "text",
							id: `${first}:model/1/0/0`,
							text: "Done.",
							streaming: false,
							final: true,
						},
					],
				}),
				turn(second, "Review it.", {
					startedAt: secondAt,
					endedAt: secondEnd,
					usage: stopped.usage,
					cost: stopped.cost,
					parts: [{ kind: "switch", id: `${second}/switch`, fields: { agent: "reviewer" } }],
				}),
			],
			usage: plus(firstUsage, stopped.usage),
			cost: { usd: firstCost.usd + 0.001, complete: false },
			// The stopped step sent its input but answered nothing: the context is the last answer's.
			context: { model: "big", inputTokens: 1_200 },
			model: { model: "small" },
			// A switch of the agent clears the model, so the newly chosen agent runs its own.
			selection,
			// The first switch recorded a selection; the second requested an agent and recorded none.
			selected: { v: 1, model: "big" },
		},
	};
}

export function compacted(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Go on.");
	const startedAt = log.start(item);
	log.compaction(item, "summary");
	log.step(item, "model/0/0", ["Going on."]);
	const endedAt = log.end(item);
	const request = log.compact();
	const requestAt = log.start(request);
	log.planned(request, "compaction/plan", { replace: [], with: [] });
	log.compaction(request, "summary");
	const requestEnd = log.end(request, {
		value: { status: "compacted", tokensBefore: 9_000, tokensAfter: 1_000 },
	});
	return {
		name: "a compaction stands where its run recorded it, and a compact request is a turn",
		events: log.events,
		expected: {
			turns: [
				turn(item, "Go on.", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "compaction",
							id: `${item}/compaction`,
							name: "summary",
							edit: { name: "summary", replace: [], with: [] },
						},
						{
							kind: "text",
							id: `${item}:model/0/0/0`,
							text: "Going on.",
							streaming: false,
							final: true,
						},
					],
				}),
				{
					...turn(request, "", {
						kind: "compact",
						startedAt: requestAt,
						endedAt: requestEnd,
						compaction: { status: "compacted", tokensBefore: 9_000, tokensAfter: 1_000 },
						parts: [
							{
								kind: "compaction",
								id: `${request}/compaction`,
								name: "summary",
								edit: { name: "summary", replace: [], with: [] },
							},
						],
					}),
					kind: "compact",
					input: null,
				},
			],
		},
	};
}

/** A request that compacts after an earlier turn, measured by a later turn's step. */
export function measuredCompaction(): WrittenCase {
	const log = new EventLog();
	const cost: Cost = { usd: 0.01, complete: true };
	const first = log.send("Read it all.");
	const firstAt = log.start(first);
	const full = spending("big", 44_000, 1_000, cost);
	log.step(first, "model/0/0", ["Read."], full.step);
	const firstEnd = log.end(first);
	const request = log.compact();
	const requestAt = log.start(request);
	const summary = spending("small", 43_000, 700, cost);
	log.step(request, "model/extension/compaction/0", [], summary.step);
	const estimates = { tokensBefore: 20_000, tokensAfter: 4_000 };
	log.compaction(request, "summary", estimates);
	const result = { status: "compacted" as const, ...estimates };
	const requestEnd = log.end(request, { value: result });
	const next = log.send("Go on.");
	const nextAt = log.start(next);
	const answered = spending("big", 29_000, 10, cost);
	log.step(next, "model/0/0", ["Going on."], answered.step);
	const nextEnd = log.end(next);
	const said = (item: string, text: string) => [
		{ kind: "text" as const, id: `${item}:model/0/0/0`, text, streaming: false, final: true },
	];
	const id = `${request}/compaction`;
	const edit = { ...estimates, name: "summary", replace: [], with: [] };
	return {
		name: "a compaction's run carries the context its next answered step measured",
		events: log.events,
		expected: {
			turns: [
				turn(first, "Read it all.", {
					startedAt: firstAt,
					endedAt: firstEnd,
					usage: full.usage,
					cost,
					parts: said(first, "Read."),
				}),
				{
					...turn(request, "", {
						kind: "compact",
						startedAt: requestAt,
						endedAt: requestEnd,
						compaction: result,
						usage: summary.usage,
						cost,
						measuredCompactions: { [id]: { before: 45_000, after: 29_000 } },
						parts: [{ kind: "compaction", id, name: "summary", edit }],
					}),
					kind: "compact",
					input: null,
				},
				turn(next, "Go on.", {
					startedAt: nextAt,
					endedAt: nextEnd,
					usage: answered.usage,
					cost,
					parts: said(next, "Going on."),
				}),
			],
			usage: { ...full.usage, inputTokens: 116_000, outputTokens: 1_710 },
			cost: { usd: 0.01 + 0.01 + 0.01, complete: true },
			context: { model: "big", inputTokens: 29_000 },
			model: { model: "big" },
		},
	};
}

export function joinedDelivery(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Count, then report.");
	const startedAt = log.start(item);
	log.step(item, "model/0/0", ["Counting."]);
	// A steer that came first joins first; the kernel writes the consumes after both records.
	const steer = log.send("also this", { delivery: "steer" });
	const result = log.result("1/tool/0/call-1");
	log.steer(item, steer, "boundary/0/joined/0");
	log.delivery(item, result, "boundary/0/joined/1");
	log.consume(steer);
	log.consume(result);
	const report = log.result("1/tool/0/report");
	log.delivery(item, report, "boundary/1/joined/0", "report");
	log.consume(report);
	log.step(item, "model/1/0", ["Counted."]);
	const endedAt = log.end(item);
	return {
		name: "a delivery stands where its run joined it, in inbox order with a steer, not as an input",
		events: log.events,
		expected: {
			turns: [
				turn(item, "Count, then report.", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "text",
							id: `${item}:model/0/0/0`,
							text: "Counting.",
							streaming: false,
							final: true,
						},
						{ kind: "input", id: steer, key: `k${steer}`, from: "caller", input: "also this" },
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
							kind: "delivery",
							id: report,
							call: "call-1",
							tool: "count",
							record: `result/${report}`,
							of: "report",
							text: "3",
						},
						{
							kind: "text",
							id: `${item}:model/1/0/0`,
							text: "Counted.",
							streaming: false,
							final: true,
						},
					],
				}),
			],
		},
	};
}

/**
 * A Call handed off to the Session records no release, so the kernel links its result's run to no
 * run; its opening delivery names the run the Call was made in, and the run shows in that turn.
 * `older`: the delivery was written before `from`, naming its member by `memberTitle`, which reads
 * as `from` with no outcome.
 */
export function handedOffDelivery(older = false): WrittenCase {
	const log = new EventLog();
	const item = log.send("Count, then stop.");
	const startedAt = log.start(item);
	log.step(item, "model/0/0", ["Started."]);
	const endedAt = log.end(item);
	const report = `${item}/tool/0/call-1/lent/report`;
	const result = log.result(report);
	const linkedAt = log.startLinked(result, null, report);
	log.delivery(result, result, "input", "report", {
		run: item,
		record: report,
		member: "g1",
		...(older
			? { memberTitle: "count · worker" }
			: { from: "count · worker", outcome: "completed" }),
		text: "all counted",
	});
	log.step(result, "model/0/0", ["Heard."]);
	const linkedEnd = log.end(result, { value: { text: "Heard.", stop: "end" } });
	return {
		name: older
			? "an older delivery's member title reads as who its report is from"
			: "a handed-off Call's result shows in the turn of the run that made it",
		events: log.events,
		expected: {
			turns: [
				turn(item, "Count, then stop.", {
					startedAt,
					endedAt,
					parts: [
						{
							kind: "text",
							id: `${item}:model/0/0/0`,
							text: "Started.",
							streaming: false,
							final: true,
						},
					],
					linked: [
						{
							item: result,
							call: report,
							state: "done",
							startedAt: linkedAt,
							endedAt: linkedEnd,
							parts: [
								{
									kind: "delivery",
									id: result,
									call: "call-1",
									tool: "count",
									record: report,
									of: "report",
									member: "g1",
									from: "count · worker",
									...(older ? {} : { outcome: "completed" }),
									text: "all counted",
								},
								{
									kind: "text",
									id: `${result}:model/0/0/0`,
									text: "Heard.",
									streaming: false,
									final: true,
								},
							],
						},
					],
				}),
			],
		},
	};
}

/**
 * A delivery a run joined and a model switch that resolved stand in one log, in either order: the
 * delivery is a part and no model's invocation, a resolved switch sets the model in effect, and a
 * later recorded invocation replaces it.
 */
function deliveryBesideSwitch(order: "delivery first" | "switch first"): WrittenCase {
	const log = new EventLog();
	const first = log.send("Count, then report.");
	const firstAt = log.start(first);
	const resolved = { v: 1 as const, model: "fake/large", thinking: "high" as const };
	const request = { model: "fake/large" };
	const small = spending("fake/small", 300, 10, { usd: 0.001, complete: true });
	if (order === "switch first") log.switch(first, { ...request, resolved });
	log.step(first, "model/0/0", ["Counting."], order === "delivery first" ? small.step : undefined);
	const result = log.result("1/tool/0/call-1");
	log.delivery(first, result, "boundary/0/joined/0");
	log.consume(result);
	log.step(first, "model/1/0", ["Counted."], order === "switch first" ? small.step : undefined);
	const firstEnd = log.end(first);
	const later: TurnView[] = [];
	if (order === "delivery first") {
		const second = log.send("Use the large one.");
		const startedAt = log.start(second);
		log.switch(second, { ...request, resolved });
		const endedAt = log.end(second);
		later.push(
			turn(second, "Use the large one.", {
				startedAt,
				endedAt,
				parts: [{ kind: "switch", id: `${second}/switch`, fields: request }],
			}),
		);
	}
	const texts = (item: string, ...words: string[]) =>
		words.map((text, step) => ({
			kind: "text" as const,
			id: `${item}:model/${step}/0/${0}`,
			text,
			streaming: false,
			final: true,
		}));
	const [counting, counted] = texts(first, "Counting.", "Counted.");
	const delivery = {
		kind: "delivery" as const,
		id: result,
		call: "call-1",
		tool: "count",
		record: `result/${result}`,
		of: "tool" as const,
		text: "3",
	};
	return {
		name: `a delivery and a resolved model switch fold together, ${order}`,
		events: log.events,
		expected: {
			turns: [
				turn(first, "Count, then report.", {
					startedAt: firstAt,
					endedAt: firstEnd,
					usage: small.usage,
					cost: small.cost,
					parts: [
						...(order === "switch first"
							? [{ kind: "switch" as const, id: `${first}/switch`, fields: request }]
							: []),
						...(counting ? [counting] : []),
						delivery,
						...(counted ? [counted] : []),
					],
				}),
				...later,
			],
			usage: small.usage,
			cost: small.cost,
			context: { model: "fake/small", inputTokens: 300 },
			// A switch after the last invocation sets the model in effect; an invocation after the
			// switch records what actually ran.
			model:
				order === "delivery first"
					? { model: "fake/large", thinking: "high" }
					: { model: "fake/small" },
			selection: request,
			selected: resolved,
		},
	};
}

export function deliveryThenSwitch(): WrittenCase {
	return deliveryBesideSwitch("delivery first");
}

export function switchThenDelivery(): WrittenCase {
	return deliveryBesideSwitch("switch first");
}
