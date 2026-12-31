// Extension operations as a client reaches them: the outcome of a call, and the description of
// what it may call and watch. The host serves them; the wire carries them through fixed
// operations whatever extensions run.
import type { Json, JsonSchema } from "@repo/data";
import type { Client } from "./client";

/**
 * Why an operation call produced no value:
 * - `no-such-operation`: the contract is served but declares no operation of that name;
 * - `unavailable`: nothing serves it now (its provider is inactive, the operation has no body,
 *   or the body's extension cannot run in that Session), or the connection to it was lost;
 * - `no-session`: a session-scoped operation was called without a Session, or with one that does
 *   not exist or that the caller does not reach;
 * - `unreachable`: the caller is a client or a view, and the operation's `reach` leaves it out;
 *   or the operation manages credentials, and the caller is not a client holding
 *   `credentials.manage`; or the call names a target the host does not have;
 * - `forbidden`: the call names a place, such as a folder on a target, the caller may not use;
 * - `invalid-input`, `invalid-output`: a value failed the operation's schema where the call
 *   crossed a trust boundary, or could not cross at all;
 * - `failed`: the body threw or rejected;
 * - `lagged`: the reader of a stream fell behind its unread limit; the stream ended after what
 *   it had accepted, and nothing replays it.
 */
export type OperationFailureReason =
	| "no-such-operation"
	| "unavailable"
	| "no-session"
	| "unreachable"
	| "forbidden"
	| "invalid-input"
	| "invalid-output"
	| "failed"
	| "lagged";

/** A type, not an interface, so an outcome is assignable to `Json` where it crosses as data. */
export type OperationFailure = {
	readonly reason: OperationFailureReason;
	readonly message: string;
};

/**
 * The outcome of one operation call: its value, or why there is none. A call never throws, so a
 * caller handles an absent provider the same way as a failing one.
 */
export type OperationOutcome<O = unknown> =
	| { readonly value: O }
	| { readonly failed: OperationFailure };

/**
 * A streaming operation's value: each output as `{ value }`, in order. A stream that fails after
 * it began (its body threw, an iterator member threw, or an output failed to cross) ends with one
 * `{ failed }`; one that ends because its signal aborted, or its caller stopped reading, gives
 * nothing more. Iterating it never throws.
 */
export type OperationStream<O = unknown> = AsyncIterable<OperationOutcome<O>>;

/** `host`: called for the whole host. `session`: called within one Session, which the body gets. */
export type OperationScope = "host" | "session";

/** Who besides other extensions may call an operation or follow an event: a client, or a view. */
export type OperationReach = "client" | "view";

/** A schema as data: as JSON Schema, or why it has no JSON Schema form. */
export type DescribedSchema =
	| { readonly jsonSchema: JsonSchema }
	| { readonly unrepresentable: string };

/** One operation a client may call. */
export interface ExtensionOperation {
	readonly contract: string;
	readonly operation: string;
	readonly scope: OperationScope;
	readonly input: DescribedSchema;
	/** Each output; of a streaming operation, each item. */
	readonly output: DescribedSchema;
	readonly streaming?: true;
	/** A sign-in: its items are `ExtensionSignInUpdate`s, answered by `extension.signInAnswer`. */
	readonly interaction?: "sign-in";
	/** The client scope a call needs beside `extension.call`'s; a sign-in always needs it. */
	readonly requires?: "credentials.manage";
}

/**
 * One step of an extension's sign-in, as its client sees it. `device`: a code the user confirms
 * at `url`, nothing sent back. `paste`: waits for one `extension.signInAnswer` naming its
 * `stepId`, with `url` the page to open; `loopback` is the redirect the provider sends the
 * browser to, which the host listens on when `listeningOnHost`, and which a client on the
 * browser's machine may catch and answer with. A paste refused is followed by a fresh one with
 * `reason`: `wrong-redirect` for a redirect elsewhere or without the flow's `state`,
 * `unmaskable` for an answer too short for the host to mask, which it did not pass on. `done` and `failed` end the flow.
 */
export type ExtensionSignInStep<Done = Json> =
	| { readonly kind: "device"; readonly url: string; readonly userCode: string }
	| {
			readonly kind: "paste";
			readonly stepId: string;
			readonly prompt: string;
			readonly secret: true;
			readonly url?: string;
			readonly loopback?: { readonly redirectUrl: string; readonly listeningOnHost: boolean };
			readonly reason?: "wrong-redirect" | "unmaskable";
	  }
	| { readonly kind: "done"; readonly value: Done }
	| {
			readonly kind: "failed";
			readonly reason: "cancelled" | "expired" | "refused" | "signed-out" | "unavailable";
	  };

/** Every item of a sign-in operation's stream; each names its flow. */
export type ExtensionSignInUpdate<Done = Json> = {
	readonly flowId: string;
	readonly step: ExtensionSignInStep<Done>;
};

/** The answer to a sign-in's `paste` step, which crosses only a protected connection. */
export type ExtensionSignInAnswer = {
	readonly flowId: string;
	readonly stepId: string;
	readonly answer: string;
};

/**
 * What one answer did: `accepted` acknowledges the submission, not that sign-in succeeded (the
 * stream says that); `unknown-flow` names no live flow this client started; `stale-step` names a
 * step that is not its flow's current one.
 */
export type ExtensionSignInAnswerResult = "accepted" | "unknown-flow" | "stale-step";

/** One event a client may watch. */
export interface ExtensionEvent {
	readonly contract: string;
	readonly event: string;
	readonly schema: DescribedSchema;
}

/**
 * Where an extension came from: `bundled`, a definition the program imported; `directory`, read
 * from disk; `git` or `npm`, fetched into a directory first.
 */
export type ExtensionSourceKind = "bundled" | "directory" | "git" | "npm";

/**
 * An extension's source as data: its kind, the text it was listed by (`spec`) for every kind but
 * `bundled`, and for a fetched source what the fetch resolved (`resolved`: a commit or an exact
 * version).
 */
export interface ExtensionSource {
	readonly kind: ExtensionSourceKind;
	readonly spec?: string;
	readonly resolved?: string;
}

/**
 * `active`: activated and serving. `blocked`: its plan blocks it, or a required extension is not
 * active. `failed`: its code did not load or its activation threw. `inactive`: optional, and the
 * host withheld a grant it requires. `disabled`: the user's selection switched it off.
 */
export type HostExtensionStatus = "active" | "blocked" | "failed" | "inactive" | "disabled";

/**
 * One authored point contribution, in definition order, without bodies or edit patches.
 * This inventory describes imported definitions, not their effective or dynamic registrations.
 */
export type DeclaredPointContribution =
	| {
			readonly contract: string;
			readonly point: string;
			readonly verb: "add" | "replace";
			readonly item: { readonly [field: string]: Json };
	  }
	| {
			readonly contract: string;
			readonly point: string;
			readonly verb: "edit" | "remove";
			readonly key: string;
	  };

/** What an active extension says is wrong with itself: one line, and optional detail. */
export interface ReportedProblem {
	readonly message: string;
	readonly detail?: string;
}

/**
 * One problem of an extension, as a client sees it; a `blocking` one keeps it from activating.
 * `kind` says what found it and is open: a host may add kinds, so a reader shows a kind it does
 * not know by its `message`. Known kinds are the planner's (`missing`, `incompatible`, `blocked`,
 * `disabled`, `selection`, `conflict`, `cycle`, `recommended`), the host's (`load` when its code
 * could not be loaded or activated, `withheld` when the host withheld a grant it requires,
 * `claimed` when another contribution holds the key of one of its own, `replaced` when another
 * extension replaces the same operation, with one message on each of them) and the extension's own
 * (`reported`).
 */
export interface HostExtensionProblem extends ReportedProblem {
	readonly kind: string;
	readonly blocking: boolean;
}

/** One extension a host holds, as a client sees it. */
export interface DescribedHostExtension {
	/**
	 * Its contract's id, or `source:` and the source as listed, without URL credentials, for a
	 * source that yielded no definition; a contract id never holds `:`.
	 */
	readonly id: string;
	/** Its package's version; empty for a source that yielded no definition. */
	readonly version: string;
	/**
	 * Its contract's version, which dependents' ranges are checked against; empty for a source that
	 * yielded no definition.
	 */
	readonly contractVersion: string;
	readonly source: ExtensionSource;
	readonly status: HostExtensionStatus;
	/** Authored point declarations, even when disabled or blocked; empty when none. */
	readonly contributions: readonly DeclaredPointContribution[];
	/** What keeps it from being active, when something does. */
	readonly problem?: string;
	/**
	 * Its planner's problems, then why the host does not run it, then those it reported, then one
	 * for each refused definition of the same id, in order; absent when it has none.
	 */
	readonly problems?: readonly HostExtensionProblem[];
}

/**
 * One state a client may read from a Session's records: a singleton with the value it reads
 * before any write, or a keyed collection with its keys' schema. Its records are those of the
 * contract's owner (`ContractRecords`), at `version` when written by this declaration.
 */
export type ExtensionState = {
	readonly contract: string;
	readonly state: string;
	readonly version: number;
	readonly schema: DescribedSchema;
} & ({ readonly initial: Json } | { readonly key: DescribedSchema });

/** One entry kind a client may read from a Session's records. */
export interface ExtensionEntry {
	readonly contract: string;
	readonly entry: string;
	readonly version: number;
	readonly data: DescribedSchema;
}

/** The host's extensions and the operations, events, states and entry kinds a client reaches now. */
export interface ExtensionsDescription {
	/** Agent prompts accept client facts beside `prompt`. */
	readonly promptContext?: true;
	readonly extensions: readonly DescribedHostExtension[];
	readonly operations: readonly ExtensionOperation[];
	readonly events: readonly ExtensionEvent[];
	readonly states: readonly ExtensionState[];
	readonly entries: readonly ExtensionEntry[];
}

/**
 * The extension members of a `Client` whose backend runs no extensions (a kernel's server, a
 * fake): it describes none, and every call and watch fails `unavailable`, as a host's does for a
 * contract nothing serves.
 */
export const noExtensions = Object.freeze({
	extensions: Object.freeze({
		describe: async (): Promise<ExtensionsDescription> => ({
			extensions: [],
			operations: [],
			events: [],
			states: [],
			entries: [],
		}),
	}),
	extension: Object.freeze({
		signInAnswer: async (): Promise<ExtensionSignInAnswerResult> => "unknown-flow",
		call: async (contract: string): Promise<OperationOutcome<never>> => ({
			failed: { reason: "unavailable", message: `Nothing serves ${contract} now.` },
		}),
		watch: async (contract: string, event: string): Promise<OperationOutcome<never>> => ({
			failed: {
				reason: "unavailable",
				message: `Nothing serves the event ${contract}.${event} now.`,
			},
		}),
	}),
}) satisfies Pick<Client, "extensions" | "extension">;

/** What a {@link cancellableStream} reads: its next item, and how leaving it early ends it. */
export interface CancellableSource<T> {
	/** Never called again before the previous call settled. */
	next(): Promise<IteratorResult<T, undefined>>;
	/** Ends the source and settles a pending `next`, which then counts as done. */
	cancel(): Promise<void>;
}

const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

/**
 * A stream whose `return()` cancels its source at once: unlike an async generator's, it runs
 * when the stream was never read and does not queue behind a pending `next()`. The stream owns
 * the order: reads reach the source one at a time, and `return()` resolves once the source's
 * `cancel` and the read in progress, if any, settled. Every later `next()`, and every one still
 * queued, is done.
 */
export function cancellableStream<T>(source: CancellableSource<T>): AsyncIterableIterator<T> {
	let over = false;
	let cancelled: Promise<void> | undefined;
	/** Reads started or waiting; with none, a read starts at once, else after the latest. */
	let reads = 0;
	/** Settles after the latest read. Never rejects. */
	let reading: Promise<void> = Promise.resolve();
	const read = async (): Promise<IteratorResult<T, undefined>> => {
		if (over) return DONE;
		const result = await source.next();
		if (result.done === true || cancelled !== undefined) {
			over = true;
			return DONE;
		}
		return result;
	};
	const stream: AsyncIterableIterator<T> = {
		[Symbol.asyncIterator]: () => stream,
		next: () => {
			const result = reads === 0 ? read() : reading.then(read);
			reads++;
			reading = Promise.allSettled([result]).then(() => {
				reads--;
			});
			return result;
		},
		return: async () => {
			if (!over) cancelled ??= source.cancel();
			over = true;
			const settled = reading;
			await cancelled;
			await settled;
			return DONE;
		},
	};
	return stream;
}

/** `source`'s items through `map`, leaving it at once when this stream is left. */
export function mappedStream<T, U>(
	source: AsyncIterable<T>,
	map: (item: T) => U,
): AsyncIterableIterator<U> {
	const items = source[Symbol.asyncIterator]();
	return cancellableStream({
		next: async () => {
			const next = await items.next();
			return next.done === true ? DONE : { done: false, value: map(next.value) };
		},
		cancel: async () => {
			await items.return?.();
		},
	});
}
