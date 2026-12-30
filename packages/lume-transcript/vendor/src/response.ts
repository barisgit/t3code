import type { Json, JsonObject } from "@repo/data";
import type { CallRecord } from "@repo/session-model";
import { thinkingId } from "./facts/thinking";
import { heldRun } from "./held";
import { addRecord, settleText } from "./parts";
import type { AssistantPart, TranscriptState } from "./state";
import { changed } from "./turns";
import type { TextPart } from "./view-types";

/** Settle the producing stream from its recorded messages. Only text is provisional. */
export function stepResponse(state: TranscriptState, record: CallRecord, seq: number): boolean {
	const value = objectOf(record.value);
	const step = objectOf(value?.step);
	if (typeof step?.text !== "string") return false;
	const slot = slotOf(record);
	const spans = recordedSpans(value?.reasoningSpans);
	const parts = responseParts(step.responseMessages, record, slot, spans);
	const reasoning =
		typeof step.reasoning === "string" &&
		step.reasoning !== "" &&
		!parts.some((part) => part.kind === "reasoning")
			? step.reasoning
			: undefined;
	const first = spans[0];
	const last = spans.at(-1);
	if (parts.length === 0 && reasoning === undefined) return false;
	const run = heldRun(state, record.run);
	if (run?.turn === undefined) return false;

	let updated = parts.length !== 0;
	if (parts.some((part) => part.kind === "text")) updated = settleText(run, slot, seq, parts);
	else for (const part of parts) if (part.kind === "reasoning") addRecord(run, { seq, part });
	if (reasoning !== undefined) {
		addRecord(run, {
			seq,
			part: {
				kind: "reasoning",
				id: thinkingId(`${record.run}:${slot}`, 0),
				text: reasoning,
				...(first === undefined || last === undefined
					? {}
					: { startedAt: first.startedAt, endedAt: last.endedAt }),
			},
		});
		updated = true;
	}
	if (updated) changed(state, run);
	return updated;
}

/**
 * The texts of a recorded step as `stepResponse` shows them. While the step streamed they were one
 * text, joined in this order, under the first one's id.
 */
export function stepTexts(record: CallRecord): readonly TextPart[] {
	const step = objectOf(objectOf(record.value)?.step);
	return responseParts(step?.responseMessages, record, slotOf(record), []).filter(
		(part) => part.kind === "text",
	);
}

/** The Call whose step recorded the text `id`, for one that had no id of its own as it streamed. */
export function laterTextCall(id: string): string | undefined {
	return /^(.+):text:\d+:\d+$/su.exec(id)?.[1];
}

/** The slot the producing stream's live text had. */
function slotOf(record: CallRecord): string {
	const stream = objectOf(record.value)?.stream;
	return typeof stream === "number" && Number.isSafeInteger(stream) && stream >= 0
		? `${record.local}/${stream}`
		: record.local;
}

/**
 * The recorded assistant parts in content order. Each run of reasoning parts that no other output
 * splits is a span of the stream's thinking: it takes the next recorded span, as the stream timed
 * them, and its first part the id the span's live thinking had.
 */
function responseParts(
	messages: Json | undefined,
	record: CallRecord,
	slot: string,
	spans: readonly Span[],
): AssistantPart[] {
	const parts: AssistantPart[] = [];
	let firstText = true;
	let runs = 0;
	let thinking = false;
	for (const { part, at } of assistantContent(messages)) {
		const { text } = part;
		const reasoning = part.type === "reasoning" && typeof text === "string" && text !== "";
		if (reasoning && !thinking) runs += 1;
		if (reasoning) {
			const span = spans[runs - 1];
			parts.push({
				kind: "reasoning",
				id: thinking
					? `${record.id}:reasoning:${at}`
					: thinkingId(`${record.run}:${slot}`, runs - 1),
				text,
				...(span === undefined ? {} : { startedAt: span.startedAt, endedAt: span.endedAt }),
			});
		}
		if (reasoning || part.type === "tool-call" || (typeof text === "string" && text !== ""))
			thinking = reasoning;
		if (part.type === "text" && typeof text === "string" && text !== "") {
			const id = firstText ? `${record.run}:${slot}` : `${record.id}:text:${at}`;
			parts.push({ kind: "text", id, text, streaming: false, final: false });
			firstText = false;
		}
	}
	return parts;
}

/** Each content part of the assistant messages, with its `<message>:<content>` ordinal. */
function* assistantContent(
	messages: Json | undefined,
): Generator<{ readonly part: JsonObject; readonly at: string }> {
	if (!Array.isArray(messages)) return;
	for (const [messageIndex, message] of messages.entries()) {
		const value = objectOf(message);
		if (value?.role !== "assistant" || !Array.isArray(value.content)) continue;
		for (const [partIndex, content] of value.content.entries()) {
			const part = objectOf(content);
			if (part !== undefined) yield { part, at: `${messageIndex}:${partIndex}` };
		}
	}
}

interface Span {
	readonly startedAt: string;
	readonly endedAt: string;
}

/** A recorded step's reasoning spans; none for a value that is not a list of them. */
function recordedSpans(value: Json | undefined): readonly Span[] {
	if (!Array.isArray(value)) return [];
	const spans: Span[] = [];
	for (const item of value) {
		const span = objectOf(item);
		if (typeof span?.startedAt !== "string" || typeof span.endedAt !== "string") return [];
		spans.push({ startedAt: span.startedAt, endedAt: span.endedAt });
	}
	return spans;
}

function objectOf(value: Json | undefined): JsonObject | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as JsonObject)
		: undefined;
}
