import type { ExactToolIdentity } from "./events";

/** The fields of an event or record that say which call occurrence it is about. */
export type ToolOccurrenceIdentity = Pick<
	ExactToolIdentity,
	"toolCallId" | "responseId" | "toolStartedEntryId" | "parentOccurrence"
>;

/**
 * Whether two observations are about one call occurrence. A provider `toolCallId` may repeat
 * within a Session, so it is never enough alone. Durable anchors win; a provisional observation
 * (a `responseId` before the durable anchor exists) matches the durable one it was promoted to,
 * and promotion also preserves the exact nested parent, when present.
 */
export function sameToolOccurrence(
	left: ToolOccurrenceIdentity,
	right: ToolOccurrenceIdentity,
): boolean {
	if (left.toolCallId !== right.toolCallId) return false;
	if (left.toolStartedEntryId !== undefined && right.toolStartedEntryId !== undefined)
		return left.toolStartedEntryId === right.toolStartedEntryId;
	if (
		left.parentOccurrence?.toolStartedEntryId !== right.parentOccurrence?.toolStartedEntryId ||
		left.parentOccurrence?.toolCallId !== right.parentOccurrence?.toolCallId
	)
		return false;
	if (left.toolStartedEntryId !== undefined || right.toolStartedEntryId !== undefined) {
		const durable = left.toolStartedEntryId === undefined ? right : left;
		const provisional = left.toolStartedEntryId === undefined ? left : right;
		return (
			provisional.responseId !== undefined &&
			((durable.parentOccurrence === undefined &&
				provisional.responseId === durable.toolStartedEntryId) ||
				provisional.responseId === durable.responseId)
		);
	}
	return left.responseId === right.responseId;
}
