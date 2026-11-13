/** Operation data for reading stored call output and for the user's shell commands. */

/** `session.readOutput` reads this many bytes when the client gives no `maxBytes`. */
export const SESSION_READ_OUTPUT_DEFAULT_BYTES = 16_384;

/** The largest `maxBytes` `session.readOutput` accepts; larger values are invalid input. */
export const SESSION_READ_OUTPUT_MAX_BYTES = 65_536;

/**
 * Reads the stored output `output://<ownerSessionId>/<outputId>` through the attachment, with the
 * attached Session's authority: it may read outputs of its own Session family. `callId` names the
 * background call the client shows the output for; where the attached Session records that call,
 * its recorded output must be the one named. A call id is never read as an output id.
 */
export interface SessionReadOutputInput {
	readonly attachmentId: string;
	readonly callId: string;
	readonly ownerSessionId: string;
	readonly outputId: string;
	readonly maxBytes?: number;
}

/**
 * `ok` carries at most `maxBytes` UTF-8 bytes ending at the current end of the call's stored
 * output and starting at a character boundary; text shorter than `maxBytes` minus 3 bytes is the
 * whole output. `unavailable` covers an owner outside the attached Session's family (reported
 * like a missing one), a call binding the Session's records contradict, and output that was never
 * stored, expired or could not be read.
 */
export type SessionReadOutputResult =
	| { readonly status: "ok"; readonly text: string }
	| { readonly status: "unavailable"; readonly message: string };

/**
 * `session.shell` resolves once the user's command ended and its record is committed to the
 * attachment's Session: `entryId` names that `host:shell` extension entry (`UserShellRecord`).
 */
export interface SessionShellResult {
	readonly entryId: string;
}

/** `stopped` once the running command's record is committed; `not_running` when none runs. */
export type SessionStopShellResult =
	| { readonly status: "stopped" }
	| { readonly status: "not_running" };

/** The extension namespace, entry type and payload version of a user shell command record. */
export const USER_SHELL_ENTRY = { ext: "host:shell", entryType: "command", version: 1 } as const;

/**
 * The data of a `host:shell` extension entry: one shell command the user ran. With `context` the
 * model receives the command and its output as user input at the Session's next step; without it
 * the record is shown to the user only.
 */
export interface UserShellRecord {
	readonly command: string;
	readonly context: boolean;
	/** `failed` covers a nonzero exit, a signal, a timeout and a command that could not start. */
	readonly status: "completed" | "failed" | "stopped";
	readonly exitCode?: number;
	readonly signal?: string;
	/** The output as shown, already bounded; a cut output ends with a notice naming the stored copy. */
	readonly output: string;
	readonly durationMs: number;
}
