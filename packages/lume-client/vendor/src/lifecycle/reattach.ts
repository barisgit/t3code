import type { ProtocolErrorCode } from "@repo/protocol";
import { ConnectionClosedError, ProtocolRequestError } from "../connection/connection";
import type { ClientClock } from "./contracts";

const FIRST_DELAY_MS = 500;
/** Retries continue at this spacing for as long as the failure stays transient. */
const MAX_DELAY_MS = 30_000;

/**
 * Failures a retry cannot cure: the request itself is wrong, the Session is unknown or forbidden,
 * or the connection is gone. Anything else the App answered (`internal`, `session_active`,
 * `conflict`, ...) names a condition that can clear.
 */
const PERMANENT_CODES: ReadonlySet<ProtocolErrorCode> = new Set([
	"invalid_request",
	"not_found",
	"forbidden",
	"unsupported_operation",
]);

/** Real timers; the abort listener clears the timer so a detached attachment holds nothing. */
export const systemClock: ClientClock = {
	sleep: (ms, signal) =>
		new Promise((resolve) => {
			if (signal.aborted) return resolve();
			const done = (): void => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done);
		}),
};

/** The wait before retry number `failures` (1-based): doubles from 0.5 s up to 30 s. */
export function reattachDelay(failures: number): number {
	return Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** (failures - 1));
}

/**
 * Whether re-attaching again can succeed. Unknown thrown values are not retried: a bug would
 * otherwise loop silently.
 */
export function isTransientReattachFailure(error: unknown): boolean {
	if (error instanceof ConnectionClosedError) return false;
	return error instanceof ProtocolRequestError && !PERMANENT_CODES.has(error.error.code);
}

/** The text the state carries for a failed attempt. */
export function reattachFailureMessage(error: unknown): string {
	if (error instanceof ProtocolRequestError) return error.error.message;
	return error instanceof Error ? error.message : String(error);
}

/** Whether a failed `session.detach` proves the lease is already gone: the App no longer knows it. */
export function isLeaseGone(error: unknown): boolean {
	return error instanceof ProtocolRequestError && error.error.code === "not_found";
}
