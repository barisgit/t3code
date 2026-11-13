import {
	type ActiveToolCallSnapshot,
	sameToolOccurrence,
	type ToolOccurrenceIdentity,
} from "@repo/protocol";
import type { Applied, SessionEventOf, SessionViewState, ToolActivity } from "./contracts";
import { missingToolOwner, observationIdentity, observedTool } from "./tool-identity";

/** Active calls are exempt; only the oldest settled exact calls are evicted. */
export const SETTLED_TOOL_ACTIVITY_LIMIT = 256;

/**
 * `tool_input_start`: a call's input begins streaming. It joins the running step's calls in the
 * same change, so a `step_retry` can drop exactly that attempt's calls.
 */
export function applyToolInputStart(
	state: SessionViewState,
	event: SessionEventOf<"tool_input_start">,
): Applied {
	const toolActivity = foldToolActivity(state, {
		...observationIdentity(state, event),
		toolCallId: event.toolCallId,
		toolId: event.toolId,
		toolName: event.toolName,
		stepIndex: event.stepIndex,
		revision: event.revision,
		phase: "input",
		status: "input",
		childSessionIds: event.childSessionIds ?? [],
		activity: [],
		...(event.parent === undefined ? {} : { parent: event.parent }),
	});

	const stepToolCallIds =
		state.stepToolCallIds === undefined ? undefined : [...state.stepToolCallIds, event.toolCallId];

	return toolActivity === state.toolActivity
		? { state, changed: [] }
		: {
				state: {
					...state,
					toolActivity,
					...(stepToolCallIds === undefined ? {} : { stepToolCallIds }),
				},
				changed: ["toolActivity"],
			};
}

/** `tool_input_update`: replace the call's provisional input snapshot. */
export function applyToolInputUpdate(
	state: SessionViewState,
	event: SessionEventOf<"tool_input_update">,
): Applied {
	if (missingToolOwner(state, event)) return { state, changed: [] };
	return foldInputSnapshot(
		state,
		event,
		continuedTool(state, event),
		event.rawSnapshot,
		event.parsedSnapshot,
	);
}

/**
 * `tool_input_append`: extend the call's held raw input, keeping the held parse unless the append
 * carries a new one. An append that does not continue the held input (no live call, a revision
 * not after the held one, or a length other than `offset`) changes nothing: the next whole update
 * or `tool_input_end` corrects the call.
 */
export function applyToolInputAppend(
	state: SessionViewState,
	event: SessionEventOf<"tool_input_append">,
): Applied {
	const current = continuedTool(state, event);
	const held = current?.rawSnapshot;
	if (current === undefined || held === undefined) return { state, changed: [] };
	if (current.revision >= event.revision || held.length !== event.offset)
		return { state, changed: [] };

	return foldInputSnapshot(
		state,
		event,
		current,
		held + event.text,
		event.parsedSnapshot ?? current.parsedSnapshot,
	);
}

function foldInputSnapshot(
	state: SessionViewState,
	event: SessionEventOf<"tool_input_update" | "tool_input_append">,
	current: ToolActivity | undefined,
	rawSnapshot: string,
	parsedSnapshot: ToolActivity["parsedSnapshot"],
): Applied {
	const toolActivity = foldToolActivity(state, {
		...observationIdentity(state, event),
		toolCallId: event.toolCallId,
		toolId: event.toolId,
		toolName: event.toolName,
		stepIndex: event.stepIndex,
		revision: event.revision,
		phase: "input",
		status: "input",
		childSessionIds: event.childSessionIds ?? current?.childSessionIds ?? [],
		// Provisional facts from the partial input. A list replaces them whole; an update that omits
		// them keeps the last ones, so a heading never falls back while the input still streams.
		activity: event.activity ?? current?.activity ?? [],
		rawSnapshot,
		...(parsedSnapshot === undefined ? {} : { parsedSnapshot }),
		bounds: event.bounds,
		...(event.parent === undefined ? {} : { parent: event.parent }),
	});

	return withToolActivity(state, toolActivity);
}

/**
 * `tool_input_end`: the call's input is complete; streamed snapshots stay on the record, and the
 * complete input's facts, when present, replace the provisional ones.
 */
export function applyToolInputEnd(
	state: SessionViewState,
	event: SessionEventOf<"tool_input_end">,
): Applied {
	if (missingToolOwner(state, event)) return { state, changed: [] };
	const current = continuedTool(state, event);
	const toolActivity = foldToolActivity(state, {
		...(current ?? {
			childSessionIds: event.childSessionIds ?? [],
			activity: [],
		}),
		...observationIdentity(state, event),
		toolCallId: event.toolCallId,
		toolId: event.toolId,
		toolName: event.toolName,
		stepIndex: event.stepIndex,
		revision: event.revision,
		phase: "input",
		status: "input",
		...(event.input === undefined ? {} : { input: event.input }),
		...(event.activity === undefined ? {} : { activity: event.activity }),
		...(event.parent === undefined ? {} : { parent: event.parent }),
	});

	return withToolActivity(state, toolActivity);
}

/**
 * The record a non-terminal event continues. A settled record belongs to an earlier call that
 * reused the id, so its fields must not leak into the new call.
 */
function continuedTool(
	state: SessionViewState,
	event: ToolOccurrenceIdentity,
): ToolActivity | undefined {
	const found = observedTool(state, event);
	return found?.phase === "settled" ? undefined : found;
}

/**
 * Acknowledged admission owns the exact call while dispatch is queued, without claiming execution.
 * Every invocation emits one `tool_admitted` before its own retirement or end, so in stream order
 * an admission of a retired anchor opens a new invocation (a recovery rerun, whose revisions
 * restart) and supersedes the evidence the earlier one left. Revisions order events within an
 * invocation; the stream orders invocations. A transport that can redeliver an earlier
 * invocation's events after a later one must deduplicate by stream cursor before folding.
 */
export function applyToolAdmitted(
	state: SessionViewState,
	event: SessionEventOf<"tool_admitted">,
): Applied {
	const identity = observationIdentity(state, event);
	const retired = state.toolActivity.filter(
		(item) => isRetiredTool(item) && sameToolOccurrence(item, identity),
	);
	const base =
		retired.length === 0
			? state
			: { ...state, toolActivity: state.toolActivity.filter((item) => !retired.includes(item)) };
	const current = observedTool(base, event);
	const toolActivity = foldToolActivity(base, {
		...observationIdentity(state, event),
		toolCallId: event.toolCallId,
		toolId: event.toolId,
		toolName: event.toolName,
		stepIndex: event.stepIndex,
		revision: event.revision,
		phase: "admitted",
		status: "running",
		input: event.input,
		activity: event.activity ?? current?.activity ?? [],
		childSessionIds: event.childSessionIds ?? current?.childSessionIds ?? [],
		...(current?.rawSnapshot === undefined ? {} : { rawSnapshot: current.rawSnapshot }),
		...(event.parent === undefined ? {} : { parent: event.parent }),
		...(event.target === undefined ? {} : { target: event.target }),
	});
	return withToolActivity(state, toolActivity);
}

/**
 * Retired evidence: ownership ended with no recorded outcome, so the record keeps only what was
 * observed (inputs, snapshots, facts, links) and answers no later callback for its occurrence.
 */
export function isRetiredTool(tool: ToolActivity): boolean {
	return tool.phase === "settled" && tool.status === "unknown" && tool.outcome === undefined;
}

/**
 * Retiring ownership is not a result: an unresolved record becomes bounded retired evidence with
 * unknown status and no outcome, so interrupted input stays inspectable. Real settled evidence
 * and already-retired evidence are untouched.
 */
export function applyToolRetired(
	state: SessionViewState,
	event: SessionEventOf<"tool_retired">,
): Applied {
	const current = observedTool(state, event);
	if (current === undefined || current.phase === "settled" || event.revision <= current.revision)
		return { state, changed: [] };
	return withToolActivity(
		state,
		foldToolActivity(state, {
			...current,
			revision: event.revision,
			phase: "settled",
			status: "unknown",
		}),
	);
}

/**
 * `tool_start` and `tool_update`: the running call's execution record. Facts an event omits keep
 * the record's current ones.
 */
export function applyToolExecution(
	state: SessionViewState,
	event: SessionEventOf<"tool_start" | "tool_update">,
): Applied {
	if (missingToolOwner(state, event)) return { state, changed: [] };
	// These records carry the executor's normalized input, never the model's raw text. Keep the
	// raw snapshot the input stream left, so a raw-text call still shows what the model wrote.
	const current = continuedTool(state, event);
	const rawSnapshot = current?.rawSnapshot;
	const callId = (event.type === "tool_start" ? event.callId : undefined) ?? current?.callId;
	const toolActivity = foldToolActivity(state, {
		...observationIdentity(state, event),
		toolCallId: event.toolCallId,
		toolId: event.toolId,
		toolName: event.toolName,
		stepIndex: event.stepIndex,
		revision: event.revision,
		phase: "execution",
		status: "running",
		childSessionIds: event.childSessionIds ?? [],
		activity: event.activity ?? current?.activity ?? [],
		input: event.input,
		...(callId === undefined ? {} : { callId }),
		...(rawSnapshot === undefined ? {} : { rawSnapshot }),
		...(event.type === "tool_update" ? { latestUpdate: event.partial, bounds: event.bounds } : {}),
		...(event.parent === undefined ? {} : { parent: event.parent }),
		...(event.target === undefined ? {} : { target: event.target }),
	});

	return withToolActivity(state, toolActivity);
}

/** `tool_link`: merge newly linked child sessions; a stale revision changes nothing. */
export function applyToolLink(
	state: SessionViewState,
	event: SessionEventOf<"tool_link">,
): Applied {
	if (missingToolOwner(state, event)) return { state, changed: [] };
	const current = observedTool(state, event);
	if (current !== undefined && (event.revision <= current.revision || isRetiredTool(current))) {
		return { state, changed: [] };
	}

	const childSessionIds = [
		...(current?.childSessionIds ?? []),
		...event.childSessionIds.filter((id) => current?.childSessionIds.includes(id) !== true),
	];

	const toolActivity = foldToolActivity(state, {
		...(current ?? {
			toolCallId: event.toolCallId,
			toolId: event.toolId,
			toolName: event.toolName,
			stepIndex: event.stepIndex,
			phase: "execution" as const,
			status: "running" as const,
			activity: [],
		}),
		...observationIdentity(state, event),
		revision: event.revision,
		childSessionIds,
	});

	return withToolActivity(state, toolActivity);
}

/**
 * `tool_end`: settle with the authoritative outcome. Aborted calls also retain their bounded
 * partial snapshot for inspection; other outcomes replace it. Facts the event carries replace
 * the record's.
 */
export function applyToolEnd(state: SessionViewState, event: SessionEventOf<"tool_end">): Applied {
	if (missingToolOwner(state, event)) return { state, changed: [] };
	const current = observedTool(state, event);
	if (current !== undefined && isRetiredTool(current)) return { state, changed: [] };
	const {
		latestUpdate,
		bounds,
		result: _result,
		cut: _cut,
		...settledCurrent
	} = current ?? {
		input: event.outcome.input,
		childSessionIds: event.childSessionIds ?? [],
		activity: event.activity ?? [],
	};

	const interrupted = event.outcome.status === "aborted";
	const toolActivity = foldToolActivity(state, {
		...settledCurrent,
		...(interrupted && latestUpdate !== undefined ? { latestUpdate } : {}),
		...(interrupted && bounds !== undefined ? { bounds } : {}),
		...(event.activity === undefined ? {} : { activity: event.activity }),
		childSessionIds: [
			...(settledCurrent.childSessionIds ?? []),
			...(event.childSessionIds ?? []).filter(
				(id) => settledCurrent.childSessionIds?.includes(id) !== true,
			),
		],
		...observationIdentity(state, event),
		toolCallId: event.toolCallId,
		toolId: event.toolId,
		toolName: event.toolName,
		stepIndex: event.stepIndex,
		revision: event.revision,
		phase: "settled",
		status: event.outcome.status,
		outcome: event.outcome,
		...(event.result === undefined ? {} : { result: event.result }),
		...(event.cut === undefined ? {} : { cut: event.cut }),
		...(event.parent === undefined ? {} : { parent: event.parent }),
		...(event.target === undefined ? {} : { target: event.target }),
	});

	return withToolActivity(state, toolActivity);
}

/**
 * `tool_forms`: replace the call's forms. They are a view of facts already folded, so the call's
 * revision stays: a later fact event must not be refused for the forms that preceded it.
 */
export function applyToolForms(
	state: SessionViewState,
	event: SessionEventOf<"tool_forms">,
): Applied {
	const found = observedTool(state, event);
	if (found === undefined || JSON.stringify(found.forms) === JSON.stringify(event.forms))
		return { state, changed: [] };

	const next = { ...found, forms: event.forms };
	return withToolActivity(
		state,
		state.toolActivity.map((item) => (item === found ? next : item)),
	);
}

/** Per-occurrence revisions never compare or transfer facts across provider-id reuse. */
export function foldToolActivity(
	state: Pick<SessionViewState, "toolActivity" | "stepResponseId">,
	record: ToolActivity,
): readonly ToolActivity[] {
	const activity = state.toolActivity;
	const identity = observationIdentity(state, record);
	const index = activity.findIndex((item) => sameToolOccurrence(item, identity));
	const existing = activity[index];
	const reused =
		existing?.phase === "settled" &&
		record.phase !== "settled" &&
		identity.toolStartedEntryId === undefined &&
		identity.responseId === undefined;
	if (existing !== undefined && !reused) {
		if (existing.revision >= record.revision) return activity;
		if (existing.phase === "settled" && record.phase !== "settled") return activity;
	}

	const next = {
		...(existing?.responseId === undefined || reused ? {} : { responseId: existing.responseId }),
		...(existing?.toolStartedEntryId === undefined || reused
			? {}
			: { toolStartedEntryId: existing.toolStartedEntryId }),
		...(existing?.parentOccurrence === undefined || reused
			? {}
			: { parentOccurrence: existing.parentOccurrence }),
		// Forms come on their own event, so a fact event must not drop the ones already folded.
		...(existing?.forms === undefined || reused ? {} : { forms: existing.forms }),
		...record,
		...identity,
	};
	const kept = reused ? activity.filter((_, itemIndex) => itemIndex !== index) : activity;
	const updated =
		index < 0 || reused
			? [...kept, next]
			: activity.map((item, itemIndex) => (itemIndex === index ? next : item));
	return trimSettledToolActivity(updated);
}

/** Both event and journal settlement retain the newest bounded settled records, never active calls. */
export function trimSettledToolActivity(
	activity: readonly ToolActivity[],
): readonly ToolActivity[] {
	const settled = activity.filter((item) => item.phase === "settled");
	if (settled.length <= SETTLED_TOOL_ACTIVITY_LIMIT) return activity;
	const evict = new Set(settled.slice(0, settled.length - SETTLED_TOOL_ACTIVITY_LIMIT));
	return activity.filter((item) => !evict.has(item));
}

/**
 * Retire legacy descendants at release, before the parent tool_end.
 * The legacy release carries no occurrence anchor, so it cannot retire exact owners: those
 * receive tool_retired from their scopes. Settled evidence remains independently readable.
 * Legacy parents precede their children in first-seen order.
 */
export function withoutUnsettledDescendants(
	activity: readonly ToolActivity[],
	toolCallId: string,
): readonly ToolActivity[] {
	// Legacy events can inherit responseId from step_start. A release has no occurrence anchor,
	// so only a single unanchored parent can establish the compatibility subtree.
	const roots = activity.filter(
		(item) => item.toolCallId === toolCallId && item.phase !== "settled",
	);
	const root = roots.length === 1 ? roots[0] : undefined;
	if (root === undefined || root.toolStartedEntryId !== undefined) return activity;
	const released = new Set([toolCallId]);
	const kept = activity.filter((item) => {
		if (
			item.toolStartedEntryId !== undefined ||
			item.parentOccurrence !== undefined ||
			item.responseId !== root.responseId ||
			item.parent === undefined ||
			!released.has(item.parent)
		)
			return true;
		released.add(item.toolCallId);
		return item.phase === "settled";
	});
	return kept.length === activity.length ? activity : kept;
}

/** The exact record of a call that the attach snapshot reports as active. */
export function activeSnapshot(call: ActiveToolCallSnapshot): ToolActivity {
	return {
		toolCallId: call.toolCallId,
		toolId: call.toolId,
		toolName: call.toolName,
		stepIndex: call.stepIndex,
		revision: call.revision,
		phase: call.phase,
		status: call.phase === "input" ? "input" : "running",
		...(call.callId === undefined ? {} : { callId: call.callId }),
		childSessionIds: call.childSessionIds ?? [],
		activity: call.activity ?? [],
		...(call.responseId === undefined ? {} : { responseId: call.responseId }),
		...(call.toolStartedEntryId === undefined
			? {}
			: { toolStartedEntryId: call.toolStartedEntryId }),
		...(call.parentOccurrence === undefined ? {} : { parentOccurrence: call.parentOccurrence }),
		...(call.parent === undefined ? {} : { parent: call.parent }),
		...(call.target === undefined ? {} : { target: call.target }),
		...(call.input === undefined ? {} : { input: call.input }),
		...(call.rawSnapshot === undefined ? {} : { rawSnapshot: call.rawSnapshot }),
		...(call.parsedSnapshot === undefined ? {} : { parsedSnapshot: call.parsedSnapshot }),
		...(call.partial === undefined ? {} : { latestUpdate: call.partial }),
		...(call.bounds === undefined ? {} : { bounds: call.bounds }),
		...(call.forms === undefined ? {} : { forms: call.forms }),
	};
}

/**
 * The discarded attempt never ran its tools and has no durable occurrence, so its interrupted
 * tool input would otherwise linger as settled rows after the next attempt. Events raised by
 * account routing carry the index of the attempt about to run, so the discarded attempt is named
 * by its `responseId` as well as by its step index.
 */
export function withoutDiscardedTools(
	state: SessionViewState,
	discarded: { readonly stepIndex: number; readonly responseId?: string | undefined },
): readonly ToolActivity[] {
	const attemptCalls = new Set(state.stepToolCallIds ?? []);
	const kept = state.toolActivity.filter(
		(call) =>
			!attemptCalls.has(call.toolCallId) ||
			call.toolStartedEntryId !== undefined ||
			(call.stepIndex !== discarded.stepIndex &&
				(discarded.responseId === undefined || call.responseId !== discarded.responseId)),
	);
	return kept.length === state.toolActivity.length ? state.toolActivity : kept;
}

/** A fold that kept the activity's identity changes nothing. */
function withToolActivity(state: SessionViewState, toolActivity: readonly ToolActivity[]): Applied {
	return toolActivity === state.toolActivity
		? { state, changed: [] }
		: { state: { ...state, toolActivity }, changed: ["toolActivity"] };
}

/** Record the latest media delivery of one tool call; the same delivery again changes nothing. */
export function applyToolMediaDelivery(
	state: SessionViewState,
	event: SessionEventOf<"tool_media_delivery">,
): Applied {
	const index = state.toolMediaDelivery.findIndex(
		(item) => item.entryId === event.entryId && item.toolCallId === event.toolCallId,
	);
	if (index >= 0 && JSON.stringify(state.toolMediaDelivery[index]) === JSON.stringify(event))
		return { state, changed: [] };
	const toolMediaDelivery = [...state.toolMediaDelivery];
	if (index < 0) toolMediaDelivery.push(event);
	else toolMediaDelivery[index] = event;
	return { state: { ...state, toolMediaDelivery }, changed: ["toolMediaDelivery"] };
}
