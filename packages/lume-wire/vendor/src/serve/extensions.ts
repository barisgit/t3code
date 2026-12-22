// Extension operations over the wire: fixed operations whatever extensions the backend serves. A call's or watch's outcome crosses as data, a refusal included; only a request the
// dispatch cannot take (its scope, its arguments) is an `error` frame.
import { type Json, thrownReason } from "@repo/data";
import type { OperationFailure, OperationOutcome } from "@repo/session-model";
import { RemoteError, type Response } from "../frames";
import { relayed, untilAborted } from "./abort";
import type { Caller, Frame } from "./dispatch";
import { deletedBy } from "./reach";

/** The operations and events the backend lets a client reach. */
async function* describeExtensions(
	{ id }: Frame<"extensions.describe">,
	{ backend, signal }: Caller,
): AsyncGenerator<Response> {
	yield { id, value: encoded(await untilAborted(backend.extensions.describe(), signal)) };
}

/** Rereads the backend's settings and extensions (`extensions.reload`); `unavailable` without. */
async function* reloadExtensions(
	{ id }: Frame<"extensions.reload">,
	{ backend, signal }: Caller,
): AsyncGenerator<Response> {
	const { reload } = backend.extensions;
	if (reload === undefined)
		throw new RemoteError("unavailable", "This backend does not reload extensions.");
	yield { id, value: encoded(await untilAborted(reload(), signal)) };
}

/**
 * Calls the backend's operation under the request's signal, so a cancel or the connection's end
 * aborts the body. A principal confined to some Sessions is answered `no-session` for one it does
 * not reach, as for one that does not exist; for any other the backend looks the Session up. The
 * call is relayed as this connection with the principal's scopes and confinement, so a sign-in it
 * starts belongs to this connection and needs `credentials.manage` from the principal, not the
 * backend's own client, and a confined principal reaches nothing beyond its Sessions.
 */
async function* callExtension(
	{ id, args: [contract, operation, input, options] }: Frame<"extension.call">,
	{ backend, principal, reach, signal, connection, attachments }: Caller,
): AsyncGenerator<Response> {
	const session = options?.session;
	if (session !== undefined && principal.sessions !== "all" && !(await reachable(reach, session)))
		return yield {
			id,
			value: {
				failed: {
					reason: "no-session",
					message: `${contract}.${operation}: no Session ${session}.`,
				},
			},
		};
	const attendanceAborted = session === undefined ? undefined : attachments.signal(session);
	const call = backend.extension.call(contract, operation, input, {
		...(session === undefined ? {} : { session }),
		signal,
		relay: {
			scopes: principal.scopes,
			connection,
			confined: principal.sessions !== "all",
			...(attendanceAborted && { attendanceAborted }),
		},
	});
	yield* answered(id, await untilAborted(call, signal), signal);
}

/** Answers a step of a sign-in this connection started; the answer is never echoed. */
async function* answerSignIn(
	{ id, args: [answer] }: Frame<"extension.signInAnswer">,
	{ backend, principal, signal, connection }: Caller,
): AsyncGenerator<Response> {
	const relay = { scopes: principal.scopes, connection, confined: principal.sessions !== "all" };
	yield {
		id,
		value: await untilAborted(backend.extension.signInAnswer(answer, { relay }), signal),
	};
}

/** Whether `reach` reaches `session`; a deleted one is not, as the host answers for any caller. */
async function reachable(reach: Caller["reach"], session: string): Promise<boolean> {
	try {
		return await reach(session);
	} catch (error) {
		if (deletedBy(error)) return false;
		throw error;
	}
}

/** Watches the backend's event until the request's signal aborts or the backend ends the watch. */
async function* watchExtension(
	{ id, args: [contract, event] }: Frame<"extension.watch">,
	{ backend, signal }: Caller,
): AsyncGenerator<Response> {
	const watch = backend.extension.watch(contract, event, { signal });
	yield* answered(id, await untilAborted(watch, signal), signal);
}

/**
 * `outcome` as frames: a failure or a value as one `value`; a stream as `opened`, each item as an
 * `outcome`, then `end`. An item that fails, or has no JSON form, is the stream's last.
 */
async function* answered(
	id: number,
	outcome: OperationOutcome<unknown>,
	signal: AbortSignal,
): AsyncGenerator<Response> {
	if ("failed" in outcome) return yield { id, value: { failed: failureOf(outcome) } };
	if (!isStream(outcome.value)) return yield { id, value: encodedOutcome(outcome.value) };
	yield { id, opened: true };
	for await (const item of relayed(outcome.value, signal)) {
		const crossing: OperationOutcome<Json> =
			"failed" in item ? { failed: failureOf(item) } : encodedOutcome(item.value);
		yield { id, outcome: crossing };
		if ("failed" in crossing) break;
	}
	yield { id, end: true };
}

/** A failure with only its reason and message, whatever else the backend's object carried. */
function failureOf({ failed }: { readonly failed: OperationFailure }): OperationFailure {
	return { reason: failed.reason, message: failed.message };
}

function isStream(value: unknown): value is AsyncIterable<OperationOutcome<unknown>> {
	return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

function encoded(value: unknown): Json {
	return JSON.parse(JSON.stringify(value ?? null)) as Json;
}

/** `value` as JSON, or `invalid-output` when it has none (a `bigint`, a cycle). */
function encodedOutcome(value: unknown): OperationOutcome<Json> {
	try {
		return { value: encoded(value) };
	} catch (error) {
		return {
			failed: { reason: "invalid-output", message: `No JSON form: ${thrownReason(error)}` },
		};
	}
}

/** The extension operations' handlers, for the dispatch's table of client operations. */
export const extensionOps = {
	"extensions.describe": describeExtensions,
	"extensions.reload": reloadExtensions,
	"extension.call": callExtension,
	"extension.watch": watchExtension,
	"extension.signInAnswer": answerSignIn,
};
