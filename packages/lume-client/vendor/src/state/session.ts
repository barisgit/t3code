import {
	acceptsTurnLifecycle,
	type SessionEventEnvelope,
	type UnknownSessionEvent,
} from "@repo/protocol";
import {
	applyAssistantReasoningAppend,
	applyAssistantReasoningUpdate,
	applyAssistantTextAppend,
	applyAssistantTextUpdate,
} from "./assistant";
import { applyCallBackground, applyCallEnd, applyCallProgress } from "./calls";
import {
	type Applied,
	type SessionEventOf,
	type SessionViewState,
	UNKNOWN_EVENT_LIMIT,
} from "./contracts";
import { applyEntriesCommitted } from "./history";
import { applyItemEvent } from "./items";
import { applyNeedsYou } from "./needs-you";
import {
	applyAccountSwitch,
	applyCompactionEnd,
	applyCompactionStart,
	applyCompactionSummaryUpdate,
	applyModelFallback,
	applySessionError,
	applyStepRetry,
} from "./notices";
import {
	applyToolAdmitted,
	applyToolEnd,
	applyToolExecution,
	applyToolForms,
	applyToolInputAppend,
	applyToolInputEnd,
	applyToolInputStart,
	applyToolInputUpdate,
	applyToolLink,
	applyToolMediaDelivery,
	applyToolRetired,
} from "./tools";
import {
	applyFollowupDelivered,
	applyInputPreparing,
	applyInputQueued,
	applyLiveStatus,
	applyPendingInputsChanged,
	applyQueueCleared,
	applySteeringInjected,
	applyStepEnd,
	applyStepStart,
	applyTurnEnd,
	applyTurnFailureDetail,
	applyTurnStart,
} from "./turn";
import {
	applySurfaceClosed,
	applySurfaceUpdated,
	applyUiRequest,
	applyUiRequestResolved,
} from "./ui";

/**
 * Fold one observed event into the session view. Each event has exactly one reducer, which makes
 * all of its domain changes in one step and reports them in a stable order; a no-op returns the
 * same state object with no changed domains.
 */
export function applySessionEvent(
	state: SessionViewState,
	envelope: SessionEventEnvelope,
): Applied {
	const event = envelope.event;
	switch (event.type) {
		case "turn_lifecycle":
			return applyTurnLifecycle(state, event);
		case "busy":
		case "waiting":
		case "idle":
			return applyLiveStatus(state, event);
		case "needs_you":
			return applyNeedsYou(state, event);
		case "input_queued":
			return applyInputQueued(state, event);
		case "steering_injected":
			return applySteeringInjected(state, event);
		case "input_preparing":
			return applyInputPreparing(state, event);
		case "followup_delivered":
			return applyFollowupDelivered(state, event);
		case "queue_cleared":
			return applyQueueCleared(state);
		case "pending_inputs_changed":
			return applyPendingInputsChanged(state, event);
		case "turn_start":
			return applyTurnBoundary(state, envelope);
		case "turn_failure_detail":
			return applyTurnFailureDetail(state, event);
		case "step_start":
			return applyStepStart(state, event);
		case "step_end":
			return applyStepEnd(state, event);
		case "turn_end":
			return applyTurnBoundary(state, envelope);

		case "assistant_reasoning_update":
			return applyAssistantReasoningUpdate(state, event);
		case "assistant_reasoning_append":
			return applyAssistantReasoningAppend(state, event);
		case "assistant_text_update":
			return applyAssistantTextUpdate(state, event);
		case "assistant_text_append":
			return applyAssistantTextAppend(state, event);

		case "tool_media_delivery":
			return applyToolMediaDelivery(state, event);
		case "tool_input_start":
			return applyToolInputStart(state, event);
		case "tool_input_update":
			return applyToolInputUpdate(state, event);
		case "tool_input_append":
			return applyToolInputAppend(state, event);
		case "tool_input_end":
			return applyToolInputEnd(state, event);
		case "tool_admitted":
			return applyToolAdmitted(state, event);
		case "tool_retired":
			return applyToolRetired(state, event);
		case "tool_start":
		case "tool_update":
			return applyToolExecution(state, event);
		case "tool_link":
			return applyToolLink(state, event);
		case "tool_end":
			return applyToolEnd(state, event);
		case "tool_forms":
			return applyToolForms(state, event);

		case "call_background":
			return applyCallBackground(state, event);
		case "call_progress":
			return applyCallProgress(state, event);
		case "call_end":
			return applyCallEnd(state, event);

		case "step_retry":
			return applyStepRetry(state, event);
		case "model_fallback":
			return applyModelFallback(state, event);
		case "account_switch":
			return applyAccountSwitch(state, event);
		case "compaction_start":
			return applyCompactionStart(state, event, envelope.timestamp);
		case "compaction_summary_update":
			return applyCompactionSummaryUpdate(state, event);
		case "compaction_end":
			return applyCompactionEnd(state, event);

		case "ui.surface.updated":
			return applySurfaceUpdated(state, event);
		case "ui.surface.closed":
			return applySurfaceClosed(state, event);
		case "ui.request":
			return applyUiRequest(state, event);
		case "ui.request.resolved":
			return applyUiRequestResolved(state, event);

		case "entries_committed":
			return applyEntriesCommitted(state, event);

		case "item_opened":
		case "item_changed":
		case "item_closed":
			return applyItemEvent(state, event);

		case "unknown":
			return applyUnknownEvent(state, event);

		case "session_error":
			return snapshotIncludesErrorsThrough(state, envelope)
				? { state, changed: [] }
				: applySessionError(state, envelope, event);

		// Other lifecycle, config and context events do not change this folded view; the attachment
		// answers `items_tree_changed` by listing the tree again.
		case "items_tree_changed":
		case "session_start":
		case "session_shutdown":
		case "config_updated":
		case "context_transformed":
			return { state, changed: [] };

		default: {
			// Compile time: an event type the cases above forget fails this assignment. Run time: a
			// public caller may still pass an event outside the typed vocabulary; it changes nothing.
			event satisfies never;
			return { state, changed: [] };
		}
	}
}

/** `turn_lifecycle`: folded when the held lifecycle accepts it or the wait barrier changes. */
function applyTurnLifecycle(
	state: SessionViewState,
	event: SessionEventOf<"turn_lifecycle">,
): Applied {
	const accepts = acceptsTurnLifecycle(state.liveState.turnLifecycle, event.lifecycle);
	const barrierChanged =
		event.waitCancellable !== undefined &&
		event.waitCancellable !== (state.liveState.waitCancellable ?? false);
	if (!accepts && !barrierChanged) return { state, changed: [] };

	// Session cancellation authority is not ownership of the public root lifecycle.
	return {
		state: {
			...state,
			liveState: {
				...state.liveState,
				...(accepts ? { turnLifecycle: event.lifecycle } : {}),
				...(event.waitCancellable === undefined ? {} : { waitCancellable: event.waitCancellable }),
			},
		},
		changed: ["liveState"],
	};
}

/** Errors already reflected by a snapshot must not be reclassified by earlier replayed events. */
function snapshotIncludesErrorsThrough(
	state: SessionViewState,
	envelope: SessionEventEnvelope,
): boolean {
	const through = state.liveState.sessionErrorsThrough;
	return through?.streamId === envelope.streamId && envelope.sequence <= through.sequence;
}

/** Fold every other turn domain even when the snapshot already owns its error-state transition. */
function applyTurnBoundary(state: SessionViewState, envelope: SessionEventEnvelope): Applied {
	const applied =
		envelope.event.type === "turn_start" ? applyTurnStart(state) : applyTurnEnd(state);
	if (
		!snapshotIncludesErrorsThrough(state, envelope) ||
		applied.state.sessionErrors === state.sessionErrors
	)
		return applied;

	const changed = applied.changed.filter((domain) => domain !== "sessionErrors");
	return {
		state: changed.length === 0 ? state : { ...applied.state, sessionErrors: state.sessionErrors },
		changed,
	};
}

/**
 * Future-vocabulary events are retained as a bounded tagged tail so frontends can surface them;
 * never silently discarded.
 */
function applyUnknownEvent(state: SessionViewState, event: UnknownSessionEvent): Applied {
	const unknownEvents = [...state.unknownEvents, event].slice(-UNKNOWN_EVENT_LIMIT);
	return { state: { ...state, unknownEvents }, changed: ["unknownEvents"] };
}
