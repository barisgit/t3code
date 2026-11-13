import type { AssetFailure } from "../primitives/assets";
import type { ReturnedInput, SessionId } from "../session/session";

export interface SessionDetachResult {
	readonly detached: true;
}

export interface SessionSendResult {
	readonly accepted: true;
}

export interface SessionSendAssetFailureResult {
	readonly accepted: false;
	readonly error: AssetFailure;
}

export interface SessionUpdateConfigResult {
	readonly updated: true;
}

/**
 * How many queued user messages left the Session undelivered; each one's `session.send` fails
 * with `not_delivered`.
 */
export interface SessionWithdrawQueuedResult {
	readonly withdrawn: number;
	/**
	 * Withdrawn input that no `session.send` of this client settles, in submission order: input a
	 * resume recovered and input a host sent for the user. It is handed back here. Omitted when none.
	 */
	readonly returned?: readonly ReturnedInput[];
}

/**
 * `killed` once the call's `call_end` (status `killed`) is committed;
 * `not_running` when the attachment's Session has no live call with that id.
 */
export type SessionKillCallResult =
	| { readonly status: "killed" }
	| { readonly status: "not_running" };

export interface ResetRequiredResult {
	readonly type: "reset_required";
	readonly sessionId: SessionId;
	readonly reason: "stream_changed" | "cursor_expired";
}

/** Completion data after an observation stream ends. */
export type SessionObserveResult =
	| { readonly type: "detached" }
	| { readonly type: "evicted" }
	| ResetRequiredResult;
