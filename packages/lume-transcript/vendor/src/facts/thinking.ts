import type { SessionEvent } from "@repo/session-model";
import { utf8Bytes, utf8Prefix } from "../bound";
import type { RunRecord, TranscriptState } from "../state";
import { changed } from "../turns";
import type { LiveThinking } from "../view-types";

// A run's live thinking: the reasoning its open model streams sent, one part per span of a
// stream, kept beside its parts and never saved. A batch is taken only while its `callback` Call
// is open and its run runs on from where the batch was sent: one the run's reader sends after the
// Call's record, or sent before the run was held or resumed, would otherwise outlive its stream.

/**
 * The most UTF-8 bytes of a span's live thinking a reader keeps: the newest, so the work of
 * showing a long span stays bounded. Its recorded parts hold all of it.
 */
export const LIVE_THINKING_LIMIT_BYTES = 64 * 1024;

type Reasoning = Extract<SessionEvent, { readonly type: "reasoning" }>;

/** Takes a reasoning batch into its run's live thinking; returns whether it changed. */
export function readReasoning(state: TranscriptState, event: Reasoning): boolean {
	const { call } = event;
	const run = state.reading.get(event.item);
	if (call === undefined || run === undefined || !state.steps.has(`${run.item}/${call}`))
		return false;
	// A batch sent before the run was held or resumed belongs to a stream that ended there.
	if (run.phase.state === "held" || event.seq < (run.stream?.resumed ?? 0)) return false;
	const slot = `${call}/${event.stream}`;
	const key = `${slot}#${event.span}`;
	const before = run.thinking?.get(key);
	if (before === undefined && event.text === "") return false;
	const { endedAt } = event;
	const text = `${run.item}:${slot}`;
	const kept = newest(before, event.text);
	const part = {
		kind: "reasoning",
		id: thinkingId(text, event.span),
		text: kept.text,
		startedAt: before?.view.part.startedAt ?? event.startedAt,
		...(endedAt === undefined ? {} : { endedAt }),
		...(kept.omitted === 0 ? {} : { omittedBytes: kept.omitted }),
	} as const;
	// Where the span stands is the loop's word for when it began, not when a reader got the text.
	const after = event.afterText === true ? { after: true as const } : {};
	run.thinking ??= new Map();
	run.thinking.set(key, { call, bytes: kept.bytes, view: { part, text, ...after } });
	changed(state, run);
	return true;
}

/**
 * The span's text with `added`, cut from the front to its newest LIVE_THINKING_LIMIT_BYTES at a
 * whole character. The work is the size of `added` and of what falls out, not of the span.
 */
function newest(
	before: { readonly bytes: number; readonly view: LiveThinking } | undefined,
	added: string,
): { readonly text: string; readonly bytes: number; readonly omitted: number } {
	const part = before?.view.part;
	const text = (part?.text ?? "") + added;
	const bytes = (before?.bytes ?? 0) + utf8Bytes(added);
	const omitted = part?.omittedBytes ?? 0;
	const excess = bytes - LIVE_THINKING_LIMIT_BYTES;
	if (excess <= 0) return { text, bytes, omitted };
	const cut = utf8Prefix(text, excess);
	return { text: text.slice(cut.units), bytes: bytes - cut.size, omitted: omitted + cut.size };
}

/**
 * The id of the reasoning a stream thought in its span `span`, whose text part has the id `text`:
 * live, and recorded as the first part of its run of reasoning parts, so the part keeps its
 * identity as its Step is recorded.
 */
export function thinkingId(text: string, span: number): string {
	return `${text}:reasoning:${span}`;
}

/** Drops the run's live thinking of the Call `call`, or all of it; returns whether any left. */
export function endThinking(state: TranscriptState, run: RunRecord, call?: string): boolean {
	const { thinking } = run;
	if (thinking === undefined) return false;
	let ended = false;
	for (const [key, live] of thinking)
		if (call === undefined || live.call === call) ended = thinking.delete(key) || ended;
	if (thinking.size === 0) delete run.thinking;
	if (ended) changed(state, run);
	return ended;
}

/** The run's live thinking as its view shows it, in the order its spans began. */
export function shownThinking(run: RunRecord): { readonly thinking?: readonly LiveThinking[] } {
	return run.thinking === undefined
		? {}
		: { thinking: [...run.thinking.values()].map((live) => live.view) };
}
