import { isTurnEnd, type SessionEntry, startedCalls } from "@repo/protocol";
import { uncommittedReasoning } from "./assistant";
import type { Applied, SessionEventOf, SessionViewState } from "./contracts";
import { settleJournalActivity } from "./journal";
import {
	appendTranscript,
	type Transcript,
	type TranscriptEntry,
	transcriptIndexOf,
	transcriptOf,
	transcriptSize,
} from "./transcript";

/**
 * Retained transcript entries above which a reader that follows the latest output prunes the
 * oldest (`historyCut`). A fixed bound, not a setting: it caps memory, and scrolling back reloads
 * pruned history page by page.
 */
export const RETAINED_ENTRY_LIMIT = 1000;
/** Newest entries an entry-triggered prune always keeps, so it happens once per this many new entries. */
export const PRUNE_KEEP = 500;
/**
 * Estimated bytes of retained entries (one per string character; see `transcriptSize`) above which
 * a following reader prunes, whatever the entry count: a few huge entries need the bound as much as
 * many small ones.
 */
export const RETAINED_BYTE_LIMIT = 32 * 1024 * 1024;
/**
 * The tail a byte-triggered prune aims to keep, half the limit so it happens once per this much new
 * output. A target, not a ceiling: the cut only moves earlier from it, to a whole-turn boundary and
 * to keep what retained state refers to, so the tail can exceed it by the turn the cut falls in.
 */
export const PRUNE_KEEP_BYTES = 16 * 1024 * 1024;

/** Whether `transcript` holds more than `RETAINED_ENTRY_LIMIT` entries or `RETAINED_BYTE_LIMIT` bytes. */
export function historyPruneDue(transcript: Transcript): boolean {
	return (
		transcript.length > RETAINED_ENTRY_LIMIT || transcriptSize(transcript) > RETAINED_BYTE_LIMIT
	);
}

/**
 * Merge a durable entry page into the transcript, deduplicated by `(sessionId, entryId)`. The
 * retained transcript and the page are both contiguous segments of one logical history, so the
 * union keeps their shared order (`mergeInPageOrder`) - never blind prepend, so a recovery page
 * that overlaps retained history cannot reorder it.
 */
export function applyEntryPage(
	state: SessionViewState,
	sessionId: string,
	entries: readonly SessionEntry[],
): Applied {
	if (entries.length === 0) return { state, changed: [] };
	if (entries.every((entry) => transcriptIndexOf(state.transcript, entry.id) >= 0))
		return { state, changed: [] };

	const transcript = transcriptOf(mergeInPageOrder(state.transcript, entries, sessionId));
	const assistantReasoning = uncommittedReasoning(state.assistantReasoning, transcript);
	const toolActivity = settleJournalActivity(state.toolActivity, transcript);

	return {
		state: { ...state, transcript, assistantReasoning, toolActivity },
		changed: [
			"transcript",
			...(toolActivity === state.toolActivity ? [] : (["toolActivity"] as const)),
			...(assistantReasoning === state.assistantReasoning ? [] : (["assistantReasoning"] as const)),
		],
	};
}

/**
 * `entries_committed`: append the committed entry, advance the descriptor's latest committed
 * anchor, and retire the entry's live reasoning in one change. An entry already in the transcript
 * changes nothing.
 */
export function applyEntriesCommitted(
	state: SessionViewState,
	event: SessionEventOf<"entries_committed">,
): Applied {
	if (transcriptIndexOf(state.transcript, event.anchor.entryId) >= 0) {
		return { state, changed: [] };
	}

	const item = { anchor: event.anchor, entry: event.entry };
	const transcript = appendTranscript(state.transcript, item);
	const descriptor =
		state.descriptor === undefined
			? undefined
			: { ...state.descriptor, latestCommitted: event.anchor };

	// Earlier entries already cleared their reasoning when they were committed
	// (and reasoning updates for committed steps are ignored), so only the
	// new entry can retire live reasoning here.
	const assistantReasoning = uncommittedReasoning(state.assistantReasoning, [item]);
	const toolActivity = settleJournalActivity(state.toolActivity, [item]);

	return {
		state: { ...state, transcript, descriptor, assistantReasoning, toolActivity },
		changed: [
			"transcript",
			...(toolActivity === state.toolActivity ? [] : (["toolActivity"] as const)),
			...(descriptor === undefined ? [] : (["descriptor"] as const)),
			...(assistantReasoning === state.assistantReasoning ? [] : (["assistantReasoning"] as const)),
		],
	};
}

/**
 * Index of the first entry to keep when pruning the transcript's oldest entries, or undefined when
 * no prune is due (`historyPruneDue`) or no safe cut exists.
 *
 * Each bound that is exceeded asks to keep a tail: the newest `PRUNE_KEEP` entries for the entry
 * limit, at most `PRUNE_KEEP_BYTES` for the byte limit. When both are exceeded the shorter tail
 * decides. A turn is never split, so the cut only moves earlier from there: a turn larger than the
 * byte budget stays whole, with the retained history over budget until a later turn ends and
 * lets the cut pass it.
 *
 * The cut follows a terminal entry and never splits an identity-linked turn. It
 * moves earlier to keep what retained state still refers to: every entry of a live background call
 * (its reply, nested-call or legacy start and `background_call`), open pending input, and the kept
 * tail of a retained compaction checkpoint, which the agent view repeats after the checkpoint.
 * A branch shows its parent's entries before its own and every Session numbers its calls from c1,
 * so a live call's id can also
 * name an inherited release; live calls are the attached Session's own, so only the latest release
 * of the id is the live call's.
 */
export function historyCut(state: SessionViewState): number | undefined {
	const transcript = state.transcript;
	if (!historyPruneDue(transcript)) return undefined;

	const indexOf = (entryId: string) => {
		const index = transcriptIndexOf(transcript, entryId);
		return index < 0 ? undefined : index;
	};
	const live = new Set(state.backgroundCalls.map((call) => call.callId));
	// The first entry of each live call: its occurrence start, else its release.
	const firsts = new Map<string, number>();
	let index = 0;
	for (const { entry } of transcript) {
		if (entry.kind === "background_call" && live.has(entry.callId)) {
			const started =
				entry.toolStartedEntryId === undefined ? undefined : indexOf(entry.toolStartedEntryId);
			firsts.set(entry.callId, started ?? index);
		}
		index += 1;
	}
	// Open prompts remain present independently of the visible history page.
	const pendingFirsts = state.liveState.pendingInputs.flatMap(({ id }) => indexOf(id) ?? []);
	const keptFrom = Math.max(
		transcript.length > RETAINED_ENTRY_LIMIT ? transcript.length - PRUNE_KEEP : 0,
		transcriptSize(transcript) > RETAINED_BYTE_LIMIT ? byteTailStart(transcript) : 0,
	);
	let bound = Math.min(keptFrom, ...firsts.values(), ...pendingFirsts);

	const spans = turnSpans(transcript, state.descriptor?.parent?.entryId);
	// Moving the cut earlier retains more checkpoints and interleaved turns.
	for (;;) {
		const cut = terminalCut(transcript, bound);
		if (cut === 0) return undefined;

		let next = spans.reduce(
			(bound, span) => (span.last >= cut ? Math.min(bound, span.first) : bound),
			cut,
		);
		for (let index = cut; index < transcript.length; index += 1) {
			const entry = transcript.at(index)?.entry;
			if (entry?.kind !== "compaction" || entry.firstKeptEntryId === null) continue;
			next = Math.min(next, indexOf(entry.firstKeptEntryId) ?? next);
		}
		if (next === cut) return cut;
		bound = next;
	}
}

/** The first position from which the entries total at most `PRUNE_KEEP_BYTES`; the length when even the last exceeds it. */
function byteTailStart(transcript: Transcript): number {
	let low = 0;
	let high = transcript.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (transcriptSize(transcript, middle) <= PRUNE_KEEP_BYTES) high = middle;
		else low = middle + 1;
	}
	return low;
}

/**
 * Drop the transcript entries before `cut` (see `historyCut`), with the settled tool activity of
 * the steps they held: a settled record whose step is gone would otherwise present as a live call.
 * The caller records the older history that now lies before the transcript.
 */
export function pruneTranscript(state: SessionViewState, cut: number): Applied {
	if (cut <= 0) return { state, changed: [] };
	const transcript = transcriptOf(state.transcript.slice(cut));

	// Calls first seen before this client attached have no response id; tool-call ids repeat
	// across responses, so such a record goes only when no retained occurrence start has its id.
	// Index ranges rather than a slice of the pruned entries: a temporary array of them can stay
	// reachable from a stale stack slot under a conservative GC and pin the whole pruned range.
	const callIdsInRange = (from: number, to: number) => {
		const calls = new Set<string>();
		for (let index = from; index < to; index += 1) {
			const entry = state.transcript.at(index)?.entry;
			if (entry !== undefined) for (const call of startedCalls(entry)) calls.add(call.toolCallId);
		}
		return calls;
	};
	const prunedStarts = new Set<string>();
	for (let index = 0; index < cut; index += 1) {
		const item = state.transcript.at(index) as TranscriptEntry;
		if (
			item.entry.kind === "step" ||
			item.entry.kind === "reply" ||
			item.entry.kind === "nested_call" ||
			item.entry.kind === "tool_started"
		)
			prunedStarts.add(item.anchor.entryId);
	}
	const prunedCalls = callIdsInRange(0, cut);
	const retainedCalls = callIdsInRange(cut, state.transcript.length);
	const toolActivity = state.toolActivity.filter((activity) => {
		if (activity.phase !== "settled") return true;
		const anchor = activity.toolStartedEntryId ?? activity.responseId;
		return anchor === undefined
			? !prunedCalls.has(activity.toolCallId) || retainedCalls.has(activity.toolCallId)
			: !prunedStarts.has(anchor);
	});

	return toolActivity.length === state.toolActivity.length
		? { state: { ...state, transcript }, changed: ["transcript"] }
		: { state: { ...state, transcript, toolActivity }, changed: ["transcript", "toolActivity"] };
}

/**
 * Merge a page into the retained transcript, both in logical history order, and keep that order.
 *
 * Order comes from the segments, never from `parentId`: the parent links do not follow the
 * logical order across a structural boundary (a fork's own writer names the creation entry, not
 * the history it follows; the store's writer entry shares its parent with the first entry of its
 * group, and the host does not carry the inherited first writer). A page is a contiguous segment
 * of the log, so an entry the retained transcript lacks goes right after the page entry before
 * it, or, when it leads the page, right before the first page entry the transcript holds. A page
 * that shares nothing with the retained transcript goes before it.
 */
function mergeInPageOrder(
	retained: Transcript,
	page: readonly SessionEntry[],
	sessionId: string,
): TranscriptEntry[] {
	const retainedIds = new Set<string>();
	for (const item of retained) retainedIds.add(item.anchor.entryId);

	const leading: TranscriptEntry[] = [];
	const before = new Map<string, TranscriptEntry[]>();
	const after = new Map<string, TranscriptEntry[]>();
	const seen = new Set<string>();
	let anchor: string | undefined;
	for (const entry of page) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		if (retainedIds.has(entry.id)) {
			if (anchor === undefined && leading.length > 0) before.set(entry.id, leading.splice(0));
			anchor = entry.id;
			continue;
		}
		const item = { anchor: { sessionId, entryId: entry.id }, entry };
		if (anchor === undefined) {
			leading.push(item);
		} else {
			const run = after.get(anchor);
			if (run === undefined) after.set(anchor, [item]);
			else run.push(item);
		}
	}

	const ordered = leading;
	for (const item of retained) {
		const id = item.anchor.entryId;
		ordered.push(...(before.get(id) ?? []), item, ...(after.get(id) ?? []));
	}
	return ordered;
}

/** Include input references, not just linked physical entries, when retaining a turn's span. */
function turnSpans(
	transcript: Transcript,
	inheritedThrough?: string,
): readonly { first: number; last: number }[] {
	const positions = new Map<string, number>();
	let index = 0;
	for (const { entry } of transcript) positions.set(entry.id, index++);
	const inheritedEnd =
		inheritedThrough === undefined ? -1 : (positions.get(inheritedThrough) ?? -1);
	const spans = new Map<
		string,
		{ first: number; last: number; started: boolean; ended: boolean }
	>();
	index = 0;
	for (const { entry } of transcript) {
		const position = index++;
		if (!("turnId" in entry) || entry.turnId === undefined) continue;
		const span = spans.get(entry.turnId) ?? {
			first: position,
			last: position,
			started: false,
			ended: false,
		};
		span.first = Math.min(span.first, position);
		span.last = Math.max(span.last, position);
		if (entry.kind === "turn_started") {
			// Inherited membership stays history; only an owned start can retain the live tail.
			span.started = position > inheritedEnd;
			for (const id of entry.inputEntryIds ?? [])
				span.first = Math.min(span.first, positions.get(id) ?? position);
		} else if (entry.kind === "turn_input") {
			span.first = Math.min(span.first, positions.get(entry.inputEntryId) ?? position);
		}
		if (isTurnEnd(entry)) span.ended = true;
		spans.set(entry.turnId, span);
	}
	return [...spans.values()].map((span) => ({
		first: span.first,
		last: span.started && !span.ended ? transcript.length : span.last,
	}));
}

/** A physical boundary is a candidate only; linked spans are checked before it is accepted. */
function terminalCut(transcript: Transcript, bound: number): number {
	let cut = bound;
	while (cut > 0) {
		const entry = transcript.at(cut - 1)?.entry;
		if (entry !== undefined && (entry.kind === "turn" || isTurnEnd(entry))) break;
		cut -= 1;
	}
	return cut;
}
