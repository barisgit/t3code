import type { TurnPart } from "../view-types";
import { EventLog } from "./events";
import { turn, type WrittenCase } from "./written";

/** Recorded reasoning survives every reader, including steps that stop without an answer. */
export function recordedReasoning(): WrittenCase {
	const log = new EventLog();
	const item = log.send("Think it through.", { delivery: "steer" });
	const startedAt = log.start(item);
	log.step(item, "first", ["Answer.", " More."], {
		reasoning: "Consider the evidence.",
		responseMessages: [
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "Consider the evidence." },
					{ type: "text", text: "Answer." },
					{ type: "reasoning", text: "Check the conclusion." },
					{ type: "text", text: " More." },
				],
			},
		],
	});
	log.mark("run.resume", item);
	log.step(item, "stopped", [], { stop: "aborted", reasoning: "Still useful." });
	log.step(item, "failed", [], {
		stop: "error",
		responseMessages: [
			{ role: "assistant", content: [{ type: "reasoning", text: "From messages alone." }] },
		],
	});
	log.step(item, "empty", [], { reasoning: "" });
	log.stepIntent(item, "cached");
	log.stepDone(item, "cached", "A cached answer.", 0, {
		responseMessages: [
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "First recorded thought." },
					{ type: "reasoning", text: "Second recorded thought." },
					{ type: "text", text: "A cached answer." },
				],
			},
		],
	});
	const endedAt = log.end(item);
	return {
		name: "recorded reasoning survives stopped steps without duplicate prose or timing",
		events: log.events,
		expected: {
			turns: [
				turn(item, "Think it through.", {
					delivery: "steer",
					startedAt,
					endedAt,
					parts: expectedReasoningParts(item),
				}),
			],
		},
	};
}

function expectedReasoningParts(item: string): TurnPart[] {
	return [
		{
			kind: "reasoning",
			id: `${item}:first/0:reasoning:0`,
			text: "Consider the evidence.",
		},
		{ kind: "text", id: `${item}:first/0`, text: "Answer.", streaming: false, final: true },
		{
			kind: "reasoning",
			id: `${item}:first/0:reasoning:1`,
			text: "Check the conclusion.",
		},
		{
			kind: "text",
			id: `${item}/first:text:0:3`,
			text: " More.",
			streaming: false,
			final: true,
		},
		{ kind: "reasoning", id: `${item}:stopped/0:reasoning:0`, text: "Still useful." },
		{ kind: "reasoning", id: `${item}:failed/0:reasoning:0`, text: "From messages alone." },
		{
			kind: "reasoning",
			id: `${item}:cached/0:reasoning:0`,
			text: "First recorded thought.",
		},
		{
			kind: "reasoning",
			id: `${item}/cached:reasoning:0:1`,
			text: "Second recorded thought.",
		},
		{
			kind: "text",
			id: `${item}:cached/0`,
			text: "A cached answer.",
			streaming: false,
			final: true,
		},
	];
}

/** Delivery comes from admission even when no run has consumed the input. */
export function pendingDelivery(): WrittenCase {
	const log = new EventLog();
	const queued = log.send("Next.");
	const steer = log.send("Change course.", { delivery: "steer" });
	return {
		name: "pending queue and steer retain their admission delivery",
		events: log.events,
		expected: {
			turns: [
				turn(queued, "Next.", { state: "pending", delivery: "queue" }),
				turn(steer, "Change course.", { state: "pending", delivery: "steer" }),
			],
		},
	};
}
