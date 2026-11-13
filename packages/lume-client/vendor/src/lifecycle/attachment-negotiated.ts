import type { LeaveIntent, SessionChoice } from "@repo/protocol";
import { type Connection, PeerOutdatedError } from "../connection/connection";

/** Negotiate on the sending link: an older peer must not silently turn stop into detach. */
export function leaveAttachment(connection: Connection, attachmentId: string, intent: LeaveIntent) {
	return connection.requestNegotiated("session.detach", (peer) => {
		if (intent === "stop" && !peer.supports("attachmentLeave"))
			throw new PeerOutdatedError("attachmentLeave", peer.minor);
		return { input: { attachmentId, intent } };
	});
}

/**
 * Negotiate on the sending link: an older peer lacks the operation and must say so by name. Async,
 * so the refusal rejects like any request failure instead of throwing at the call.
 */
export async function chooseForAttachment(
	connection: Connection,
	attachmentId: string,
	choice: SessionChoice,
) {
	return connection.requestNegotiated("session.choose", (peer) => {
		if (!peer.supports("sessionChoices")) throw new PeerOutdatedError("sessionChoices", peer.minor);
		return { input: { attachmentId, choice } };
	});
}
