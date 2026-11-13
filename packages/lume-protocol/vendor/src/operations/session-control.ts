/** Operations that stop or release a Session's work, and their result contracts. */

import type { SessionWithdrawQueuedResult } from "./results";

/** Work-control members of OperationMap; existing field meanings remain additive. */
export interface SessionControlOperations {
	readonly "session.withdrawQueued": {
		readonly input: {
			readonly attachmentId: string;
			/** Limit withdrawal to user input without extension source, including recovered input. */
			readonly userOnly?: boolean;
			/**
			 * Withdraw only the messages sent with these `session.send` `inputId`s, each 1 to 128
			 * characters; absent, every message whose sender awaits its delivery.
			 */
			readonly inputIds?: readonly string[];
		};
		readonly result: SessionWithdrawQueuedResult;
	};
	readonly "session.abort": {
		readonly input: {
			readonly attachmentId: string;
			/**
			 * Stop only the turn with this id, and only while it runs; otherwise `aborted: false`.
			 * A guarded abort keeps queued input for the next turn; an unguarded one discards it.
			 */
			readonly turnId?: string;
		};
		readonly result: SessionAbortResult;
	};
	/** Stops all of the Session's work for good; see {@link SessionStopResult}. */
	readonly "session.stop": {
		readonly input: { readonly attachmentId: string };
		readonly result: SessionStopResult;
	};
	readonly "session.skipPreparation": {
		readonly input: { readonly attachmentId: string };
		readonly result: SessionSkipPreparationResult;
	};
}

/** Results of the operations that stop or release a Session's work. */
export interface SessionAbortResult {
	/** False only for an abort guarded by `turnId` whose turn was not running; nothing stopped. */
	readonly aborted: boolean;
}

/**
 * `session.stop` stops the turn, background calls, services and agents, then records that the user
 * stopped the work so a later open offers nothing to recover. It resolves once the work stopped;
 * the attachment and the Session stay, and new input starts new work.
 */
export interface SessionStopResult {
	readonly stopped: true;
}

/** Whether a delivery-time preparation was waiting and was given up for the text as sent. */
export interface SessionSkipPreparationResult {
	readonly skipped: boolean;
}

/** Every intent accepted by connection-wide or attachment-scoped leave. */
export const LEAVE_INTENTS = ["stop", "detach"] as const;

/**
 * How a client leaves its selected attachments: `stop` stops work with no nondeparting,
 * non-preview attachment, even on the same connection, so a later open can offer it for recovery;
 * `detach` leaves everything running.
 */
export type LeaveIntent = (typeof LEAVE_INTENTS)[number];

/**
 * `app.leave` resolves once each stop has committed its entry and sealed its Session, and ends
 * the connection's attachments. It does not close the connection, and does not wait for stopped
 * processes to exit.
 */
export interface AppLeaveResult {
	readonly left: true;
}
