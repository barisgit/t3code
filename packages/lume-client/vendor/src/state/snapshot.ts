import { type AttachmentSnapshot, sameToolOccurrence } from "@repo/protocol";
import { foldSnapshotPart, uncommittedReasoning } from "./assistant";
import type {
	Applied,
	AssistantReasoningActivity,
	AssistantTextActivity,
	ChangedDomain,
	SessionViewState,
} from "./contracts";
import { settleJournalActivity } from "./journal";
import { NO_NEEDS, sameNeeds } from "./needs-you";
import { stepRetryNotice } from "./notices";
import { activeSnapshot } from "./tools";
import { orderSurfaces } from "./ui";

/** The view of an attachment before its first snapshot: recovering, with nothing loaded. */
export function initialSessionView(): SessionViewState {
	return {
		descriptor: undefined,
		liveState: {
			state: "idle",
			pendingSteerCount: 0,
			pendingFollowupCount: 0,
			pendingInputs: [],
			assistantText: [],
			toolActivity: [],
		},
		transcript: [],
		olderHistory: { status: "start", paged: false },
		pendingInteractions: [],
		capabilities: [],
		renderers: [],
		collections: [],
		toolActivity: [],
		toolMediaDelivery: [],
		assistantText: [],
		assistantReasoning: [],
		backgroundCalls: [],
		needsYou: NO_NEEDS,
		endedCalls: [],
		items: [],
		itemTotal: 0,
		itemPartial: true,
		itemOutcomes: [],
		turnFailureDetails: [],
		sessionErrors: [],
		unknownEvents: [],
		surfaces: [],
		status: "recovering",
	};
}

/** The snapshot's assistant text parts folded onto those of `state` it still lists. */
function reconcileAssistantText(
	state: SessionViewState,
	snapshot: AttachmentSnapshot,
): readonly AssistantTextActivity[] {
	const activeIds = new Set(
		snapshot.liveState.assistantText.map((text) => `${text.responseId}:${text.contentIndex}`),
	);
	const retained = state.assistantText.filter((text) =>
		activeIds.has(`${text.responseId}:${text.contentIndex}`),
	);
	return snapshot.liveState.assistantText.reduce<readonly AssistantTextActivity[]>(
		(current, text) => foldSnapshotPart(current, text),
		retained,
	);
}

/** The same for reasoning, dropping what the transcript already committed. */
function reconcileReasoning(
	state: SessionViewState,
	snapshot: AttachmentSnapshot,
): readonly AssistantReasoningActivity[] {
	const parts = snapshot.liveState.assistantReasoning ?? [];
	const activeIds = new Set(parts.map((part) => `${part.responseId}:${part.contentIndex}`));
	return uncommittedReasoning(
		parts.reduce<readonly AssistantReasoningActivity[]>(
			(current, part) => foldSnapshotPart(current, part),
			state.assistantReasoning.filter((part) =>
				activeIds.has(`${part.responseId}:${part.contentIndex}`),
			),
		),
		state.transcript,
	);
}

/** Reconcile the attach snapshot; retains already-reconciled transcript entries. */
export function applyAttachSnapshot(
	state: SessionViewState,
	snapshot: AttachmentSnapshot,
): Applied {
	const assistantText = reconcileAssistantText(state, snapshot);
	const assistantReasoning = reconcileReasoning(state, snapshot);

	// Membership and values are authoritative after a gap, even when a reused id's revision is lower.
	const active = snapshot.liveState.toolActivity.map(activeSnapshot);
	const retained = state.toolActivity.filter(
		(call) => call.phase === "settled" && !active.some((item) => sameToolOccurrence(call, item)),
	);
	const toolActivity = settleJournalActivity([...retained, ...active], state.transcript);

	// Replace, never merge: a call that ended during an observation gap is gone.
	const backgroundCalls = snapshot.liveState.backgroundCalls ?? [];

	// Replaced like background calls: the retry may have settled during an observation gap.
	const retry = snapshot.liveState.stepRetry;
	const stepRetry = retry === undefined ? undefined : stepRetryNotice(retry);

	// Replace running work after a gap. Like compaction_start, an active snapshot supersedes an
	// earlier unsuccessful notice; without a replacement operation its partial summary stays.
	const compaction = snapshot.liveState.compaction;

	const next: SessionViewState = {
		descriptor: snapshot.session,
		liveState: { ...snapshot.liveState, pendingInputs: snapshot.liveState.pendingInputs ?? [] },
		transcript: state.transcript,
		olderHistory: state.olderHistory,
		pendingInteractions: snapshot.ui.pendingInteractions,
		surfaces: orderSurfaces(snapshot.ui.surfaces),
		capabilities: snapshot.capabilities,
		renderers: snapshot.renderers,
		collections: snapshot.collections ?? [],
		assistantText,
		assistantReasoning,
		toolActivity,
		toolMediaDelivery: [],
		backgroundCalls,
		// Replace, not merge: the snapshot is authoritative for both sets.
		needsYou: snapshot.liveState.needsYou ?? NO_NEEDS,
		endedCalls: state.endedCalls,
		// Replaced by the items the attach lists once it has them, so a gap leaves none stale.
		items: state.items,
		itemTotal: state.itemTotal,
		itemPartial: state.itemPartial,
		...(state.itemNextCursor === undefined ? {} : { itemNextCursor: state.itemNextCursor }),
		...(state.itemRevision === undefined ? {} : { itemRevision: state.itemRevision }),
		...(state.itemError === undefined ? {} : { itemError: state.itemError }),
		itemOutcomes: state.itemOutcomes,
		// Each reason belongs to a durable turn the snapshot cannot change, so it outlives the gap.
		turnFailureDetails: state.turnFailureDetails,
		// Replace, not merge: an error may have arrived or cleared during the observation gap.
		sessionErrors: snapshot.liveState.sessionErrors ?? [],
		unknownEvents: state.unknownEvents,
		...(stepRetry === undefined ? {} : { stepRetry }),
		...(compaction === undefined ? {} : { compaction: { ...compaction } }),
		...(compaction !== undefined || state.compactionFailure === undefined
			? {}
			: { compactionFailure: state.compactionFailure }),
		status: "live",
	};
	return { state: next, changed: changedByAttach(state, next) };
}

/** The domains a snapshot changed from the view it replaced. */
function changedByAttach(
	state: SessionViewState,
	next: SessionViewState,
): readonly ChangedDomain[] {
	return [
		"descriptor",
		"liveState",
		"surfaces",
		"pendingInteractions",
		...(state.sessionErrors.length === 0 && next.sessionErrors.length === 0
			? []
			: (["sessionErrors"] as const)),
		...(state.toolMediaDelivery.length === 0 ? [] : (["toolMediaDelivery"] as const)),
		...(next.assistantText === state.assistantText ? [] : (["assistantText"] as const)),
		...(next.assistantReasoning === state.assistantReasoning
			? []
			: (["assistantReasoning"] as const)),
		...(next.toolActivity === state.toolActivity ? [] : (["toolActivity"] as const)),
		...(next.backgroundCalls.length === 0 && state.backgroundCalls.length === 0
			? []
			: (["backgroundCalls"] as const)),
		...(sameNeeds(state.needsYou, next.needsYou) ? [] : (["needsYou"] as const)),
		...(next.stepRetry === undefined && state.stepRetry === undefined
			? []
			: (["stepRetry"] as const)),
		// The turn's notices are not part of a snapshot; a dropped one is a change.
		...(state.modelFallback === undefined ? [] : (["modelFallback"] as const)),
		...(state.accountSwitch === undefined ? [] : (["accountSwitch"] as const)),
		...(next.compaction === undefined && state.compaction === undefined
			? []
			: (["compaction"] as const)),
		// The snapshot ends a recovery, so the failure shown so far no longer holds.
		...(state.reattachFailure === undefined ? [] : (["recovery"] as const)),
	];
}

/** Every domain, so a restarted view reports each as changed. */
const ALL_DOMAINS: Record<ChangedDomain, true> = {
	transcript: true,
	liveState: true,
	surfaces: true,
	pendingInteractions: true,
	descriptor: true,
	assistantText: true,
	assistantReasoning: true,
	toolActivity: true,
	toolMediaDelivery: true,
	stepRetry: true,
	modelFallback: true,
	accountSwitch: true,
	compaction: true,
	turnFailureDetails: true,
	sessionErrors: true,
	backgroundCalls: true,
	needsYou: true,
	items: true,
	unknownEvents: true,
	olderHistory: true,
	recovery: true,
};

/**
 * The view of a snapshot of another Session than the one shown: nothing of the shown Session
 * carries over, because its transcript and activity cannot reconcile into the new one's.
 */
export function restartFromSnapshot(snapshot: AttachmentSnapshot): Applied {
	const { state } = applyAttachSnapshot(initialSessionView(), snapshot);
	return { state, changed: Object.keys(ALL_DOMAINS) as ChangedDomain[] };
}
