import type { Json } from "@repo/data";
import {
	checkedEvents,
	InputRefused,
	type SessionEvent,
	type WatchItem,
} from "@repo/session-model";
import {
	RemoteError,
	type Request,
	type Response,
	type SessionFrame,
	type SubmissionFrame,
} from "../frames";
import { closedOnAbort, relayed, untilAborted } from "./abort";
import type { Attachments } from "./attachments";
import type { Backend } from "./reach";

export function json(value: unknown): Json {
	return JSON.parse(JSON.stringify(value ?? null)) as Json;
}

async function valueReply(
	id: number,
	pending: Promise<unknown>,
	signal: AbortSignal,
): Promise<Response> {
	return { id, value: json(await untilAborted(pending, signal)) };
}

/** An input the Session refused outright (`InputRefused`) answers as the `refused` code. */
function refusal(error: unknown): never {
	throw error instanceof InputRefused ? new RemoteError("refused", error.message) : error;
}

/** Relays a Session's events as `event` frames, then `end`. */
async function* streamed(
	id: number,
	events: AsyncIterable<SessionEvent>,
	signal: AbortSignal,
): AsyncGenerator<Response> {
	for await (const event of relayed(events, signal)) yield { id, event };
	yield { id, end: true };
}

/** Relays a watch's snapshot and events as frames of their own kind, then `end`. */
async function* watched(
	id: number,
	items: AsyncIterable<WatchItem>,
	signal: AbortSignal,
): AsyncGenerator<Response> {
	for await (const item of relayed(items, signal)) yield { id, ...item };
	yield { id, end: true };
}

// A method left out of a switch leaves its request here, where it is not `never`: a compile error.
export function unhandled(_request: never): never {
	throw new Error("Unhandled request.");
}

/** Answers Session methods through a retained handle or a request-scoped observation. */
export async function* sessionFrame(
	backend: Backend,
	request: Request & SessionFrame,
	signal: AbortSignal,
	attachments: Attachments,
): AsyncGenerator<Response> {
	const { id } = request;
	const borrowed = request.attachment === undefined;
	const session =
		request.attachment === undefined
			? await untilAborted(backend.sessions.observe(request.session), signal)
			: attachments.find(request.session, request.attachment);
	const close = borrowed ? closedOnAbort(session, signal) : undefined;
	try {
		switch (request.method) {
			case "events":
				// From `after`, so a reconnecting client misses nothing and sees nothing twice.
				// Checked before the spread, which would take a scalar for no options.
				checkedEvents(request.args[0]);
				yield* streamed(id, session.events({ ...request.args[0], signal }), signal);
				return;
			case "watch":
				yield* watched(id, session.watch({ ...request.args[0], signal }), signal);
				return;
			case "send":
				// A repeated key reports a duplicate and a refused input answers here.
				yield await valueReply(
					id,
					attachments
						.find(request.session, request.attachment)
						.send(...request.args)
						.accepted()
						.catch(refusal),
					signal,
				);
				return;
			case "submission":
				yield {
					id,
					value: attachments.find(request.session, request.attachment).submission(...request.args)
						.key,
				};
				return;
			case "fork":
				yield {
					id,
					value: json(
						await attachments.attach(
							id,
							attachments.find(request.session, request.attachment).fork(...request.args),
							signal,
						),
					),
				};
				return;
			case "info":
				yield await valueReply(id, session.info(), signal);
				return;
			case "inbox":
				yield await valueReply(id, session.inbox(), signal);
				return;
			case "waits":
				yield await valueReply(id, session.waits(), signal);
				return;
			case "complete":
				yield await valueReply(
					id,
					attachments.find(request.session, request.attachment).complete(...request.args),
					signal,
				);
				return;
			case "children":
				yield await valueReply(id, session.children(), signal);
				return;
			case "history":
				yield await valueReply(id, session.history(...request.args), signal);
				return;
			case "page":
				yield await valueReply(id, session.page(...request.args), signal);
				return;
			case "running":
				yield await valueReply(id, session.running(), signal);
				return;
			case "calls":
				yield await valueReply(id, session.calls(...request.args), signal);
				return;
			case "cancelCall":
				yield await valueReply(
					id,
					attachments.find(request.session, request.attachment).cancelCall(...request.args),
					signal,
				);
				return;
			case "stop":
				yield await valueReply(
					id,
					attachments.find(request.session, request.attachment).stop(...request.args),
					signal,
				);
				return;
			case "resolve":
				yield await valueReply(
					id,
					attachments.find(request.session, request.attachment).resolve(...request.args),
					signal,
				);
				return;
			case "recover":
				yield await valueReply(
					id,
					attachments.find(request.session, request.attachment).recover(...request.args),
					signal,
				);
				return;
			case "compact":
				yield await valueReply(
					id,
					attachments
						.find(request.session, request.attachment)
						.compact(...request.args)
						.catch(refusal),
					signal,
				);
				return;
			case "abort":
				yield await valueReply(
					id,
					attachments.find(request.session, request.attachment).abort(),
					signal,
				);
				return;
			case "close":
				// Consume only this attachment; its host decides whether any attendee remains.
				await attachments.close(request.session, request.attachment, request.args[0]);
				yield { id, value: null };
				return;
			default:
				return unhandled(request);
		}
	} finally {
		// Only a by-ID observation belongs to this request.
		await close?.();
	}
}

export async function* submissionFrame(
	backend: Backend,
	request: Request & SubmissionFrame,
	signal: AbortSignal,
	attachments: Attachments,
): AsyncGenerator<Response> {
	const { id } = request;
	const borrowed = request.attachment === undefined;
	const session =
		request.attachment === undefined
			? await untilAborted(backend.sessions.observe(request.session), signal)
			: attachments.find(request.session, request.attachment);
	const close = borrowed ? closedOnAbort(session, signal) : undefined;
	const item = session.submission(request.key);
	try {
		switch (request.method) {
			case "accepted":
				yield { id, value: json(await untilAborted(item.accepted(), signal)) };
				return;
			case "result":
				yield { id, value: json(await untilAborted(item.result(), signal)) };
				return;
			case "events":
				yield* streamed(id, item.events({ signal }), signal);
				return;
			case "withdraw":
				yield {
					id,
					value: await untilAborted(
						attachments
							.find(request.session, request.attachment)
							.submission(request.key)
							.withdraw(),
						signal,
					),
				};
				return;
			case "abort":
				yield {
					id,
					value: json(
						await untilAborted(
							attachments.find(request.session, request.attachment).submission(request.key).abort(),
							signal,
						),
					),
				};
				return;
			default:
				return unhandled(request);
		}
	} finally {
		await close?.();
	}
}
