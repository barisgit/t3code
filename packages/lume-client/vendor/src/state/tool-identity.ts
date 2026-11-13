import { sameToolOccurrence, type ToolOccurrenceIdentity } from "@repo/protocol";
import type { SessionViewState, ToolActivity } from "./contracts";

/** Older streamed events inherit the observed step; explicit wire identity is never overwritten. */
export function observationIdentity(
	state: Pick<SessionViewState, "stepResponseId">,
	event: ToolOccurrenceIdentity,
): ToolOccurrenceIdentity {
	const responseId =
		event.responseId ?? (event.toolStartedEntryId === undefined ? state.stepResponseId : undefined);
	return {
		toolCallId: event.toolCallId,
		...(responseId === undefined ? {} : { responseId }),
		...(event.toolStartedEntryId === undefined
			? {}
			: { toolStartedEntryId: event.toolStartedEntryId }),
		...(event.parentOccurrence === undefined ? {} : { parentOccurrence: event.parentOccurrence }),
	};
}

/** Continuations also belong to an invocation: recovery may reuse a durable anchor, not its callbacks. */
export function observedTool(
	state: SessionViewState,
	event: ToolOccurrenceIdentity,
): ToolActivity | undefined {
	const identity = observationIdentity(state, event);
	return state.toolActivity.find(
		(item) =>
			sameToolOccurrence(item, identity) &&
			(item.responseId === undefined ||
				identity.responseId === undefined ||
				item.responseId === identity.responseId),
	);
}

/** New exact callbacks continue existing ownership; legacy producers may start with any event. */
export function missingToolOwner(state: SessionViewState, event: ToolOccurrenceIdentity): boolean {
	return (
		(event.responseId !== undefined || event.toolStartedEntryId !== undefined) &&
		observedTool(state, event) === undefined
	);
}
