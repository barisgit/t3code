import type { SessionEntry, ToolActivityFact } from "@repo/protocol";
import type { ToolActivity } from "./contracts";
import { isRetiredTool, trimSettledToolActivity } from "./tools";
import type { Transcript, TranscriptEntry } from "./transcript";

type Entry<K extends SessionEntry["kind"]> = Extract<SessionEntry, { kind: K }>;

/** A retained reply with its available results; absent results stay running or incomplete. */
export interface JournalStep {
	readonly reply: Entry<"reply">;
	/** Call-index order, not completion order. */
	readonly results: readonly Entry<"result">[];
	readonly complete: boolean;
	/** Closed by matching step_settled or legacy turn.stepIds, never by a slim turn terminal. */
	readonly closed: boolean;
}

const stepsByTranscript = new WeakMap<Transcript, readonly JournalStep[]>();

/**
 * Groups the retained physical pages without changing their entries or cursors. Results whose
 * reply has not arrived wait in the transcript. Re-evaluate after each page or live commit;
 * the same immutable transcript returns the same view, with no duplicate reply ids.
 */
export function journalSteps(transcript: Transcript): readonly JournalStep[] {
	const cached = stepsByTranscript.get(transcript);
	if (cached !== undefined) return cached;
	const replies = new Map<string, Entry<"reply">>();
	const results = new Map<string, Map<number, Entry<"result">>>();
	const closed = new Set<string>();
	const settled = new Map<string, string>();
	for (const { entry } of transcript) {
		if (entry.kind === "reply") replies.set(entry.id, entry);
		else if (entry.kind === "result") {
			let step = results.get(entry.stepId);
			if (step === undefined) {
				step = new Map();
				results.set(entry.stepId, step);
			}
			step.set(entry.index, entry);
		} else if (entry.kind === "step_settled") settled.set(entry.stepId, entry.turnId);
		else if (entry.kind === "turn") for (const id of entry.stepIds ?? []) closed.add(id);
	}
	const steps = [...replies.values()].map((reply): JournalStep => {
		const available = results.get(reply.id);
		const ordered = reply.calls.flatMap((call, index) => {
			const result = available?.get(index);
			return result?.toolCallId === call.toolCallId &&
				(result.turnId === undefined || result.turnId === reply.turnId)
				? [result]
				: [];
		});
		return {
			reply,
			results: ordered,
			complete: ordered.length === reply.calls.length,
			closed:
				closed.has(reply.id) ||
				(reply.turnId !== undefined && settled.get(reply.id) === reply.turnId),
		};
	});
	stepsByTranscript.set(transcript, steps);
	return steps;
}

/**
 * Results retire exact live activity and replace retired evidence with the durable outcome; later
 * anchored carriers replace facts, including settled ones.
 */
export function settleJournalActivity(
	activity: readonly ToolActivity[],
	entries: Iterable<TranscriptEntry>,
): readonly ToolActivity[] {
	if (
		!activity.some((item) => item.toolStartedEntryId !== undefined || item.responseId !== undefined)
	)
		return activity;
	const results = new Map<string, Map<string, Entry<"result">>>();
	const facts = new Map<string, readonly ToolActivityFact[]>();
	const key = (anchor: string, call: string) => JSON.stringify([anchor, call]);
	for (const { entry } of entries) {
		if (entry.kind === "result") {
			let step = results.get(entry.stepId);
			if (step === undefined) {
				step = new Map();
				results.set(entry.stepId, step);
			}
			step.set(entry.toolCallId, entry);
			const activity =
				entry.toolActivity !== undefined && Object.hasOwn(entry.toolActivity, entry.toolCallId)
					? entry.toolActivity[entry.toolCallId]
					: undefined;
			if (activity !== undefined) facts.set(key(entry.stepId, entry.toolCallId), activity);
		}
		for (const replacement of entry.toolActivityReplacements ?? [])
			facts.set(key(replacement.toolStartedEntryId, replacement.toolCallId), replacement.activity);
	}
	let changed = false;
	const settled = activity.map((item) => {
		const response = item.toolStartedEntryId ?? item.responseId;
		const result = response === undefined ? undefined : results.get(response)?.get(item.toolCallId);
		const replacement =
			response === undefined ? undefined : facts.get(key(response, item.toolCallId));
		if (result === undefined || (item.phase === "settled" && !isRetiredTool(item))) {
			if (replacement === undefined || replacement === item.activity) return item;
			changed = true;
			return { ...item, activity: replacement };
		}
		changed = true;
		const { latestUpdate, bounds, result: _result, cut: _cut, ...current } = item;
		return {
			...current,
			activity: replacement ?? item.activity,
			...(result.status === "aborted" && latestUpdate !== undefined ? { latestUpdate } : {}),
			...(result.status === "aborted" && bounds !== undefined ? { bounds } : {}),
			phase: "settled" as const,
			status: result.status,
			result: result.content.output,
			...(result.cut === undefined ? {} : { cut: result.cut }),
		};
	});
	return changed ? trimSettledToolActivity(settled) : activity;
}
