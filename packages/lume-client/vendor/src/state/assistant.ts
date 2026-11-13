import type {
	Applied,
	AssistantReasoningActivity,
	AssistantTextActivity,
	SessionEventOf,
	SessionViewState,
} from "./contracts";
import { type TranscriptEntry, transcriptIndexOf } from "./transcript";

/**
 * `assistant_reasoning_update`: fold a reasoning revision. Reasoning of a step already committed
 * to the transcript is ignored, so a late update cannot revive retired live reasoning.
 */
export function applyAssistantReasoningUpdate(
	state: SessionViewState,
	event: SessionEventOf<"assistant_reasoning_update">,
): Applied {
	return foldReasoning(state, event, event.textSnapshot);
}

/** `assistant_reasoning_append`: extend the held reasoning; see `appendedText`. */
export function applyAssistantReasoningAppend(
	state: SessionViewState,
	event: SessionEventOf<"assistant_reasoning_append">,
): Applied {
	const textSnapshot = appendedText(state.assistantReasoning, event);
	return textSnapshot === undefined
		? { state, changed: [] }
		: foldReasoning(state, event, textSnapshot);
}

/** `assistant_text_update`: fold a text revision; a stale revision changes nothing. */
export function applyAssistantTextUpdate(
	state: SessionViewState,
	event: SessionEventOf<"assistant_text_update">,
): Applied {
	return foldText(state, event, event.textSnapshot);
}

/** `assistant_text_append`: extend the held text; see `appendedText`. */
export function applyAssistantTextAppend(
	state: SessionViewState,
	event: SessionEventOf<"assistant_text_append">,
): Applied {
	const textSnapshot = appendedText(state.assistantText, event);
	return textSnapshot === undefined ? { state, changed: [] } : foldText(state, event, textSnapshot);
}

/**
 * The part's text after `append`, or `undefined` when the append does not continue the held part:
 * none is held, its revision is not older, or its length is not `offset`. Such an append has
 * nothing to extend (an update was missed, or the part was replaced by an attach snapshot); the
 * next whole update or the committed entry corrects the part.
 */
function appendedText(
	activity: readonly AssistantTextActivity[],
	append: SessionEventOf<"assistant_text_append" | "assistant_reasoning_append">,
): string | undefined {
	const held = activity.find(
		(item) => item.responseId === append.responseId && item.contentIndex === append.contentIndex,
	);
	if (held === undefined || held.revision >= append.revision) return undefined;
	return held.textSnapshot.length === append.offset ? held.textSnapshot + append.text : undefined;
}

function foldText(
	state: SessionViewState,
	event: SessionEventOf<"assistant_text_update" | "assistant_text_append">,
	textSnapshot: string,
): Applied {
	const assistantText = foldAssistantText(state.assistantText, {
		stepIndex: event.stepIndex,
		responseId: event.responseId,
		contentIndex: event.contentIndex,
		revision: event.revision,
		textSnapshot,
		bounds: event.bounds,
	});

	return assistantText === state.assistantText
		? { state, changed: [] }
		: { state: { ...state, assistantText }, changed: ["assistantText"] };
}

function foldReasoning(
	state: SessionViewState,
	event: SessionEventOf<"assistant_reasoning_update" | "assistant_reasoning_append">,
	textSnapshot: string,
): Applied {
	const committed = transcriptIndexOf(state.transcript, event.responseId);
	const kind = state.transcript.at(committed)?.entry.kind;
	if (committed >= 0 && (kind === "step" || kind === "reply" || kind === "attempt"))
		return { state, changed: [] };

	const assistantReasoning = foldAssistantText(state.assistantReasoning, {
		stepIndex: event.stepIndex,
		responseId: event.responseId,
		contentIndex: event.contentIndex,
		revision: event.revision,
		textSnapshot,
		bounds: event.bounds,
		...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
		...(event.span === undefined ? {} : { span: { ...event.span } }),
	});

	return assistantReasoning === state.assistantReasoning
		? { state, changed: [] }
		: { state: { ...state, assistantReasoning }, changed: ["assistantReasoning"] };
}

/**
 * Fold one assistant text or reasoning revision by response and content identity. A revision at
 * or below the retained one keeps the list's identity.
 */
export function foldAssistantText<T extends AssistantTextActivity>(
	activity: readonly T[],
	next: T,
): readonly T[] {
	const index = activity.findIndex(
		(item) => item.responseId === next.responseId && item.contentIndex === next.contentIndex,
	);
	if (index >= 0 && (activity[index] as T).revision >= next.revision) {
		return activity;
	}

	if (index < 0) return [...activity, next];
	const updated = [...activity];
	updated[index] = next;
	return updated;
}

/**
 * Fold one part of an attach snapshot. The snapshot is the server's current text, so it also
 * replaces a held part of the same revision whose text differs: the server re-masks a part after
 * a secret registration without a new revision, and the held text may be the less masked one. Only
 * a higher held revision, an event that raced the snapshot, wins; identical text keeps the held
 * part.
 */
export function foldSnapshotPart<T extends AssistantTextActivity>(
	activity: readonly T[],
	next: T,
): readonly T[] {
	const held = activity.find(
		(item) => item.responseId === next.responseId && item.contentIndex === next.contentIndex,
	);
	if (held?.revision === next.revision && held.textSnapshot !== next.textSnapshot) {
		return activity.map((item) => (item === held ? next : item));
	}

	return foldAssistantText(activity, next);
}

/** Durable response identity wins even when recovery precedes terminal delivery. */
export function uncommittedReasoning(
	activity: readonly AssistantReasoningActivity[],
	transcript: Iterable<TranscriptEntry>,
): readonly AssistantReasoningActivity[] {
	// Most commits arrive with no live reasoning; skip the whole-transcript scan.
	if (activity.length === 0) return activity;
	const committed = new Set<string>();
	for (const item of transcript)
		if (["step", "reply", "attempt"].includes(item.entry.kind)) committed.add(item.anchor.entryId);
	const retained = activity.filter((part) => !committed.has(part.responseId));
	return retained.length === activity.length ? activity : retained;
}
