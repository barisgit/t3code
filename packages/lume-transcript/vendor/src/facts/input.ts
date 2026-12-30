import type { Json, JsonObject } from "@repo/data";
import type { InputPresentation } from "@repo/session-model";
import { heldRecord, heldRun } from "../held";
import { addRecord, replaceRecord } from "../parts";
import type { RunRecord, TranscriptState } from "../state";
import { changed } from "../turns";

function object(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Text ordinals count neither media nor file parts, even inside a wrapped prompt. */
export function inputTexts(input: Json): string[] {
	if (typeof input === "string") return [input];
	if (!object(input)) return [];
	if (input.prompt !== undefined) return inputTexts(input.prompt);
	if (!Array.isArray(input.content)) return [];
	return input.content.flatMap((part) =>
		object(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
	);
}

/** Display text for a person's part only, never for a report or delegated task. */
export function humanInput(text: string, hint?: InputPresentation): string | undefined {
	return hint?.source === undefined ? shownInput(text, hint) : undefined;
}

/** What a reader is shown of a part, whoever it is from: `text` without its `context`. */
export function shownInput(text: string, hint?: InputPresentation): string {
	if (!hint?.context) return text;
	let from = 0;
	let body = "";
	for (const { start, end } of hint.context) {
		body += text.slice(from, start);
		from = end;
	}
	return body + text.slice(from);
}

/** A converted Call already stores its final value. Only the release and its historical time
 * are absent from the foreground replay, which did not actually start a background job. */
export function presentOutcome(state: TranscriptState, data: Json): boolean {
	if (!object(data) || data.v !== 1) return false;
	const { run: item, record, status, endedAt, durationMs } = data;
	if (
		typeof item !== "string" ||
		typeof record !== "string" ||
		typeof endedAt !== "string" ||
		!Number.isFinite(Date.parse(endedAt))
	)
		return false;
	if (status !== "done" && status !== "failed" && status !== "cancelled" && status !== "unknown")
		return false;
	const run = heldRun(state, item);
	if (!run) return false;
	const index = heldRecord(state, run, record, false);
	if (typeof index !== "number") return false;
	const part = run.records[index]?.part;
	if (part?.kind !== "tool" || part.status !== (status === "done" ? "done" : "failed"))
		return false;
	let startedAt = part.startedAt;
	if (durationMs !== undefined) {
		if (typeof durationMs !== "number" || durationMs < 0) return false;
		const time = new Date(Date.parse(endedAt) - durationMs);
		if (!Number.isFinite(time.getTime())) return false;
		startedAt = time.toISOString();
	}
	replaceRecord(run, index, {
		...part,
		yielded: true,
		status,
		endedAt,
		...(startedAt ? { startedAt } : {}),
	});
	changed(state, run);
	return true;
}

function boundary(text: string, offset: Json | undefined): offset is number {
	if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > text.length)
		return false;
	// The previous unit must not start a surrogate pair that ends here.
	return (text.codePointAt(offset - 1) ?? 0) <= 0xffff;
}

function validPart(value: unknown, text: string): value is InputPresentation {
	if (!object(value)) return false;
	const { source, context, task, report } = value;
	if (task !== undefined && (task !== true || source === undefined || report !== undefined))
		return false;
	if (
		report !== undefined &&
		(source === undefined || !object(report) || typeof report.record !== "string" || !report.record)
	)
		return false;
	if (
		source !== undefined &&
		(typeof source !== "string" || !source.trim() || /\p{Cc}/u.test(source))
	)
		return false;
	if (context === undefined) return true;
	if (!Array.isArray(context)) return false;
	let last = 0;
	for (const span of context) {
		if (!object(span)) return false;
		const { start, end } = span;
		if (!boundary(text, start) || !boundary(text, end) || start < last || end <= start)
			return false;
		last = end;
	}
	return true;
}

/** Whether the recorded presentation belongs to these input texts, including all span boundaries. */
export function validInputPresentation(
	parts: readonly unknown[],
	texts: readonly string[],
): parts is readonly InputPresentation[] {
	return parts.length === texts.length && texts.every((text, i) => validPart(parts[i], text));
}

/** The hints an input was sent with; none when they do not fit its texts, so none hides any. */
export function sentPresentation(item: {
	readonly input: Json;
	readonly presentation?: readonly InputPresentation[];
}): { readonly presentation?: readonly InputPresentation[] } {
	const { input, presentation } = item;
	return Array.isArray(presentation) && validInputPresentation(presentation, inputTexts(input))
		? { presentation }
		: {};
}

/** A window retains the joined part, not the steer's original pending input record. */
export function presentInput(state: TranscriptState, data: Json): boolean {
	if (!object(data) || data.v !== 1) return false;
	const { item, key, parts } = data;
	if (typeof item !== "string" || !item || typeof key !== "string" || !Array.isArray(parts))
		return false;
	const run = state.steerRuns.get(item);
	const index = run?.byId.get(item);
	const part = index === undefined ? undefined : run?.records[index]?.part;
	const input = state.inputs.get(item);
	const target = part ?? input;
	if (!target) {
		state.missed = true;
		return false;
	}
	if (target.kind !== "input" || target.key !== key) return false;
	if (!validInputPresentation(parts, inputTexts(target.input))) return false;
	if (part?.kind === "input" && run !== undefined && index !== undefined) {
		replaceRecord(run, index, { ...part, presentation: parts });
		changed(state, run);
	} else if (input !== undefined) {
		input.presentation = parts;
		changed(state, input);
	}
	return true;
}

/** The input `item` as a steer part of `into` at `seq`. */
export function steerPart(
	state: TranscriptState,
	into: RunRecord,
	item: string,
	seq: number,
): void {
	const input = state.inputs.get(item);
	if (input === undefined || into.byId.has(item)) return;
	const { key, from, input: sent, presentation } = input;
	addRecord(into, {
		seq,
		part: {
			kind: "input",
			id: item,
			key,
			from,
			input: sent,
			...(presentation && { presentation }),
		},
	});
	state.steerRuns.set(item, into);
	changed(state, into);
}
