import type { BackgroundCallSnapshot } from "@repo/protocol";
import {
	type Applied,
	ENDED_CALL_LIMIT,
	type EndedBackgroundCall,
	type SessionEventOf,
	type SessionViewState,
} from "./contracts";
import { withoutUnsettledDescendants } from "./tools";

/**
 * `call_background`: a call left the turn. Adding it and dropping its unsettled descendants'
 * tool activity are one change, so no reader sees the call live beside its abandoned children.
 */
export function applyCallBackground(
	state: SessionViewState,
	event: SessionEventOf<"call_background">,
): Applied {
	if (state.backgroundCalls.some((call) => call.callId === event.callId)) {
		return { state, changed: [] };
	}

	const call: BackgroundCallSnapshot = {
		callId: event.callId,
		toolName: event.toolName,
		service: event.service,
		startedAt: event.startedAt,
		...(event.activity === undefined ? {} : { activity: event.activity }),
		...(event.progress === undefined ? {} : { progress: event.progress }),
		...(event.target === undefined ? {} : { target: event.target }),
		...(event.noun === undefined ? {} : { noun: event.noun }),
		...(event.storedOutput === undefined ? {} : { storedOutput: event.storedOutput }),
	};

	// Calls are released out of start order (a service at once, others at their deadline).
	const backgroundCalls = [...state.backgroundCalls, call].sort(byStart);
	const toolActivity = withoutUnsettledDescendants(state.toolActivity, event.toolCallId);

	return toolActivity === state.toolActivity
		? { state: { ...state, backgroundCalls }, changed: ["backgroundCalls"] }
		: {
				state: { ...state, backgroundCalls, toolActivity },
				changed: ["backgroundCalls", "toolActivity"],
			};
}

/** `call_progress`: replace a live call's progress; an unknown call changes nothing. */
export function applyCallProgress(
	state: SessionViewState,
	event: SessionEventOf<"call_progress">,
): Applied {
	const index = state.backgroundCalls.findIndex((call) => call.callId === event.callId);
	if (index === -1) return { state, changed: [] };

	const backgroundCalls = state.backgroundCalls.with(index, {
		...(state.backgroundCalls[index] as BackgroundCallSnapshot),
		progress: event.progress,
	});
	return { state: { ...state, backgroundCalls }, changed: ["backgroundCalls"] };
}

/** `call_end`: record the end in the bounded tail and retire the live call. */
export function applyCallEnd(state: SessionViewState, event: SessionEventOf<"call_end">): Applied {
	const ended: EndedBackgroundCall = {
		callId: event.callId,
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		status: event.status,
		...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
		...(event.storedOutput === undefined ? {} : { storedOutput: event.storedOutput }),
	};

	const endedCalls = [...state.endedCalls, ended].slice(-ENDED_CALL_LIMIT);
	const backgroundCalls = state.backgroundCalls.filter((call) => call.callId !== event.callId);

	return {
		state: {
			...state,
			endedCalls,
			// An unknown call keeps the live set's identity: no live-call state changes.
			backgroundCalls:
				backgroundCalls.length === state.backgroundCalls.length
					? state.backgroundCalls
					: backgroundCalls,
		},
		changed: ["backgroundCalls"],
	};
}

/** Start order, as the Session lists live calls: ties fall back to numeric call id order. */
function byStart(a: BackgroundCallSnapshot, b: BackgroundCallSnapshot): number {
	return a.startedAt - b.startedAt || a.callId.localeCompare(b.callId, "en", { numeric: true });
}
