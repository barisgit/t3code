import { TOOL_OUTPUT_LIMIT_BYTES } from "../bound";
import { EventLog } from "./events";
import { turn, type WrittenCase } from "./written";

// A case of tool outputs at and over the bound, so every reader shows the same heads and sizes.

/** Three bytes in UTF-8, so the bound falls inside a character. */
const WIDE = "€";

export function outputsOverTheBound(): WrittenCase {
	const bound = TOOL_OUTPUT_LIMIT_BYTES;
	const wideText = WIDE.repeat(Math.floor(bound / 3) + 1);
	const wideHead = WIDE.repeat(Math.floor(bound / 3));
	const large = { output: "x".repeat(bound) };
	const atBound = "y".repeat(bound - 2);
	const log = new EventLog();
	const item = log.send("Read it all.");
	const startedAt = log.start(item);
	const calls = ["tool/0/call-1", "tool/0/call-2", "tool/0/call-3"] as const;
	const times = [
		{ text: wideText, value: "short" },
		{ text: "short", value: large },
		{ text: "z".repeat(bound), value: atBound },
	].map(({ text, value }, index) => {
		const call = calls[index] as string;
		const called = log.tool(item, call, "read");
		const read = log.settle(item, call, { status: "done", value, text });
		return { startedAt: called, endedAt: read };
	});
	const endedAt = log.end(item);
	const part = (index: number) =>
		({
			kind: "tool",
			id: `${item}/${calls[index]}`,
			tool: "read",
			status: "done",
			input: {},
			...times[index],
		}) as const;
	return {
		name: "a tool output over the bound keeps its text's head and its value's size",
		events: log.events,
		expected: {
			turns: [
				turn(item, "Read it all.", {
					startedAt,
					endedAt,
					parts: [
						{ ...part(0), value: "short", text: wideHead, textBytes: wideText.length * 3 },
						{ ...part(1), valueBytes: JSON.stringify(large).length, text: "short" },
						{ ...part(2), valueOmitted: { bytes: bound }, text: "z".repeat(bound) },
					],
				}),
			],
		},
	};
}
