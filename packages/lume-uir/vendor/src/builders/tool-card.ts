import {
	DIFF_RENDERER,
	type DiffData,
	diffJson,
	OUTPUT_STREAM_RENDERER,
	type OutputStreamData,
	outputStreamJson,
	SOURCE_RENDERER,
	type SourceData,
	sourceJson,
} from "../model/tool-card";
import type { SemanticNode } from "../model/types";

/**
 * A call's terminal output as an output stream node. Its fallback is the live text, or nothing
 * for settled output, which a plain client reads from the call itself.
 */
export function outputStream(data: OutputStreamData): SemanticNode {
	return {
		kind: "semantic",
		renderer: OUTPUT_STREAM_RENDERER,
		data: outputStreamJson(data),
		fallback: { kind: "text", text: data.text ?? "" },
	};
}

/** A change to a file's text as a diff node; its fallback is the change in unified-diff lines. */
export function diff(data: DiffData): SemanticNode {
	const lines = data.hunks?.flatMap((hunk) =>
		hunk.lines.map(
			(line) => `${{ context: " ", removed: "-", added: "+" }[line.kind]}${line.text}`,
		),
	) ?? [
		...(data.removed === undefined ? [] : data.removed.split("\n").map((line) => `-${line}`)),
		...(data.added === undefined ? [] : data.added.split("\n").map((line) => `+${line}`)),
	];
	return {
		kind: "semantic",
		renderer: DIFF_RENDERER,
		data: diffJson(data),
		fallback:
			data.label === undefined
				? { kind: "code", code: lines.join("\n") }
				: {
						kind: "column",
						children: [
							{ kind: "text", text: data.label, emphasis: "dim" },
							{ kind: "code", code: lines.join("\n") },
						],
					},
	};
}

/**
 * A file's lines as a source node. Its fallback is the lines it carries, or nothing for lines that
 * are the call's output, which a plain client reads from the call itself.
 */
export function source(data: SourceData): SemanticNode {
	return {
		kind: "semantic",
		renderer: SOURCE_RENDERER,
		data: sourceJson(data),
		fallback: { kind: "code", code: data.text ?? "" },
	};
}
