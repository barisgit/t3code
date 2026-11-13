import type { ProtocolValue } from "../primitives/values";

/** Machine-readable failure codes of a protocol response; each says what the sender may do next. */
export const PROTOCOL_ERROR_CODES = [
	"invalid_request",
	"not_found",
	"conflict",
	"forbidden",
	"unsupported_operation",
	"internal",
	// A kill whose call did not stop within the stop wait; the message names the call.
	"kill_timeout",
	// The Session is owned by another App or process; the message names the Session.
	// `details.ownerPid` is the process its lock file records, when it records one.
	"session_active",
	// A sent message left the Session's queue undelivered: withdrawn, aborted, or closed before it
	// was recorded. `details.sequence` is its place in the submission order when it had one.
	"not_delivered",
	// A sent message the Session kept when it closed: it is saved in the Session's log.
	"retained",
	// A sent message the Session closed on while its record was being written, and the log cannot
	// say whether the record is there. The sender neither restores nor resends it.
	"delivery_unknown",
	// User input to a Session with no model; nothing was recorded, so the sender keeps the text.
	"model_required",
	// A hello from a web build the host no longer serves; the client reloads its code before it
	// connects again.
	"client_outdated",
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

export interface ProtocolError {
	readonly code: ProtocolErrorCode;
	readonly message: string;
	readonly details?: ProtocolValue;
}
