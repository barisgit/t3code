import {
	type Applied,
	type ChangedDomain,
	type SessionEventOf,
	type SessionViewState,
	TURN_FAILURE_DETAIL_LIMIT,
} from "./contracts";
import { sessionErrorsAtTurnEnd, sessionErrorsAtTurnStart } from "./notices";

/** `busy`, `waiting`, `idle`: the Session's live status. */
export function applyLiveStatus(
	state: SessionViewState,
	event: SessionEventOf<"busy" | "waiting" | "idle">,
): Applied {
	return {
		state: { ...state, liveState: { ...state.liveState, state: event.type } },
		changed: ["liveState"],
	};
}

/** `input_queued`: one more pending steer or follow-up, by delivery. */
export function applyInputQueued(
	state: SessionViewState,
	event: SessionEventOf<"input_queued">,
): Applied {
	const liveState =
		event.delivery === "steer"
			? { ...state.liveState, pendingSteerCount: state.liveState.pendingSteerCount + 1 }
			: { ...state.liveState, pendingFollowupCount: state.liveState.pendingFollowupCount + 1 };
	return { state: { ...state, liveState }, changed: ["liveState"] };
}

/** `steering_injected`: the injected steers leave the pending count, which never goes below zero. */
export function applySteeringInjected(
	state: SessionViewState,
	event: SessionEventOf<"steering_injected">,
): Applied {
	const liveState = {
		...state.liveState,
		pendingSteerCount: Math.max(0, state.liveState.pendingSteerCount - event.count),
	};
	return { state: { ...state, liveState }, changed: ["liveState"] };
}

/** `followup_delivered`: the delivered follow-ups leave the pending count, never below zero. */
export function applyFollowupDelivered(
	state: SessionViewState,
	event: SessionEventOf<"followup_delivered">,
): Applied {
	const liveState = {
		...state.liveState,
		pendingFollowupCount: Math.max(0, state.liveState.pendingFollowupCount - event.count),
	};
	return { state: { ...state, liveState }, changed: ["liveState"] };
}

/** `input_preparing`: `liveState.preparingInput` is set while user input waits on preparation. */
export function applyInputPreparing(
	state: SessionViewState,
	event: SessionEventOf<"input_preparing">,
): Applied {
	const { preparingInput: _previous, ...rest } = state.liveState;
	const liveState = event.active ? { ...rest, preparingInput: true as const } : rest;
	return { state: { ...state, liveState }, changed: ["liveState"] };
}

/**
 * `queue_cleared`: the counts become those of the input the Session still lists. A discard keeps
 * recovered input queued after a failed turn, and the Session publishes its list before this event.
 */
export function applyQueueCleared(state: SessionViewState): Applied {
	const { pendingInputs } = state.liveState;
	const pendingSteerCount = pendingInputs.filter((input) => input.delivery === "steer").length;
	const liveState = {
		...state.liveState,
		pendingSteerCount,
		pendingFollowupCount: pendingInputs.length - pendingSteerCount,
	};
	return { state: { ...state, liveState }, changed: ["liveState"] };
}

/** `pending_inputs_changed`: the Session's whole pending input list replaces the held one. */
export function applyPendingInputsChanged(
	state: SessionViewState,
	event: SessionEventOf<"pending_inputs_changed">,
): Applied {
	const liveState = { ...state.liveState, pendingInputs: event.inputs };
	return { state: { ...state, liveState }, changed: ["liveState"] };
}

/**
 * `turn_start`: a new request makes an earlier compaction failure stale. Turn failure reasons stay:
 * each belongs to its own failed turn. Session errors stay until this turn ends.
 */
export function applyTurnStart(state: SessionViewState): Applied {
	const sessionErrors = sessionErrorsAtTurnStart(state.sessionErrors);
	const changed: ChangedDomain[] = [];
	if (state.compactionFailure !== undefined) changed.push("compaction");
	if (sessionErrors !== state.sessionErrors) changed.push("sessionErrors");
	if (changed.length === 0) return { state, changed };

	const { compactionFailure: _stale, ...rest } = state;
	return { state: { ...rest, sessionErrors }, changed };
}

/** `turn_failure_detail`: the turn's reason, replacing an earlier one of the same turn. */
export function applyTurnFailureDetail(
	state: SessionViewState,
	event: SessionEventOf<"turn_failure_detail">,
): Applied {
	const { turnId, detail } = event;
	const others = state.turnFailureDetails.filter((held) => held.turnId !== turnId);
	const turnFailureDetails = [...others, { turnId, detail }].slice(-TURN_FAILURE_DETAIL_LIMIT);
	return { state: { ...state, turnFailureDetails }, changed: ["turnFailureDetails"] };
}

/** `step_start`: begin tracking the step's tool calls and its response id. */
export function applyStepStart(
	state: SessionViewState,
	event: SessionEventOf<"step_start">,
): Applied {
	const { stepResponseId: _previous, ...rest } = state;
	return {
		state: {
			...rest,
			stepToolCallIds: [],
			...(event.responseId === undefined ? {} : { stepResponseId: event.responseId }),
		},
		changed: [],
	};
}

/**
 * `step_end`: settle the retry notice and the step's live assistant text and reasoning in one
 * change.
 */
export function applyStepEnd(state: SessionViewState, event: SessionEventOf<"step_end">): Applied {
	// A step ending settles any retry notice: either the retried attempt ended, or (for
	// a further retry) a new step_retry follows at once.
	const settled = state.stepRetry === undefined ? state : withoutStepRetry(state);
	const changed: ChangedDomain[] = settled === state ? [] : ["stepRetry"];
	if (event.responseId === undefined) return { state: settled, changed };

	const assistantText = state.assistantText.filter((text) => text.responseId !== event.responseId);
	const assistantReasoning = state.assistantReasoning.filter(
		(part) => part.responseId !== event.responseId,
	);
	if (assistantText.length !== state.assistantText.length) changed.push("assistantText");
	if (assistantReasoning.length !== state.assistantReasoning.length)
		changed.push("assistantReasoning");

	return changed.length === 0
		? { state, changed }
		: { state: { ...settled, assistantText, assistantReasoning }, changed };
}

/**
 * `turn_end`: clear every turn-scoped live domain, and the Session errors held since before the
 * turn started, in one change.
 */
export function applyTurnEnd(state: SessionViewState): Applied {
	const changed: ChangedDomain[] = [];
	if (state.assistantText.length > 0) changed.push("assistantText");
	if (state.assistantReasoning.length > 0) changed.push("assistantReasoning");
	if (state.stepRetry !== undefined) changed.push("stepRetry");
	if (state.modelFallback !== undefined) changed.push("modelFallback");
	if (state.accountSwitch !== undefined) changed.push("accountSwitch");
	const sessionErrors = sessionErrorsAtTurnEnd(state.sessionErrors);
	if (sessionErrors !== state.sessionErrors) changed.push("sessionErrors");
	if (changed.length === 0) return { state, changed };

	const { modelFallback: _fallback, accountSwitch: _switch, ...settled } = withoutStepRetry(state);
	return {
		state: { ...settled, assistantText: [], assistantReasoning: [], sessionErrors },
		changed,
	};
}

function withoutStepRetry(state: SessionViewState): SessionViewState {
	const { stepRetry: _cleared, ...rest } = state;
	return rest;
}
