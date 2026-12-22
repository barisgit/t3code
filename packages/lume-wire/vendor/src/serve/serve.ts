import type { SchemaIssue } from "@repo/data";
import { type CloseReason, type Connection, fitsFrame } from "../connection";
import { invalidRequest } from "../contracts/catalog";
import { parseEnvelope } from "../envelope";
import {
	type CancelFrame,
	type HelloFrame,
	protocolVersion,
	type Request,
	type Response,
	tooLarge,
} from "../frames";
import { type ConnectionLimits, DEFAULT_WIRE_LIMITS, wireLimits } from "../limits";
import { Attachments } from "./attachments";
import { type Backend, type DispatchConnection, dispatch, type Principal } from "./dispatch";

/** The bounds of one served connection. */
export type { ConnectionLimits } from "../limits";

/** What a connection is held to unless `ServeOptions.limits` says otherwise. */
export const connectionLimits: ConnectionLimits = DEFAULT_WIRE_LIMITS;

export interface ServeOptions {
	readonly backend: Backend;
	/** The principal a `hello`'s token names, or `undefined` to refuse the connection. */
	authenticate(token: string): Promise<Principal | undefined>;
	readonly limits?: Partial<ConnectionLimits>;
	/** The server has verified a protected peer or terminates transport security for it. */
	readonly protected?: boolean;
}

/** Raw bytes allowed in each received frame until authentication succeeds. */
export const PREAUTH_FRAME_BYTES = DEFAULT_WIRE_LIMITS.preauthFrameBytes;

/** Close codes of a web socket (RFC 6455): policy violation and a condition to retry after. */
const POLICY = 1008;
const TRY_AGAIN = 1013;

const encoder = new TextEncoder();

/** Holds `work` in `settling` until it settles; its failure is answered where it happens. */
function track(settling: Set<Promise<void>>, work: Promise<void>): void {
	settling.add(work);
	work.finally(() => settling.delete(work)).catch(() => undefined);
}

/** The authenticated connection's own cancel, through the same accounted sender as any answer. */
function cancelled(
	request: Request & CancelFrame,
	open: ReadonlyMap<number, AbortController>,
): Response {
	const invalid = invalidRequest(request);
	if (invalid !== undefined) return { id: request.id, error: { code: "invalid", ...invalid } };
	open.get(request.stream)?.abort();
	return { id: request.id, value: null };
}

/**
 * Serves one connection: a `hello` with the version and a token first, then every request through
 * `dispatch` for the principal the token named, each with its own signal. A `cancel` aborts the
 * stream it names; a closed connection aborts every open request. Nothing here cancels a run.
 *
 * Each answer's next frame is pulled once the connection is `ready()`, so a stream is read from
 * the backend only as fast as the peer takes it. The connection closes, with a stated reason, when
 * it holds more than `bufferedBytes` unsent (1013), when no hello is admitted within `helloMs`,
 * when more than `earlyFrames` or `earlyBytes` wait behind a pending hello, or once a refused
 * hello's answer is sent (1008). Resolves `closed` once the connection has ended and its requests
 * have settled; none waits for the backend past the end, only for the views it closes.
 */
export function serveConnection(
	connection: Connection,
	options: ServeOptions,
): { readonly closed: Promise<void> } {
	const limits = wireLimits(options.limits);
	const caps = inboundCaps(connection, limits);
	const open = new Map<number, AbortController>();
	// Aborted once the connection has closed: no frame starts work after it, and a hello that
	// settles later drains nothing.
	const ending = new AbortController();
	const ended = new Promise<"ended">((done) => {
		ending.signal.addEventListener("abort", () => done("ended"), { once: true });
	});
	const scope: DispatchConnection = {
		ended: ending.signal,
		maxFrameBytes: limits.maxFrameBytes,
		protected: options.protected === true || connection.protected === true,
		accountFlows: new Map(),
		attachments: new Attachments(limits.maxFrameBytes),
	};
	const settling = new Set<Promise<void>>();
	let principal: Principal | undefined;
	let greeting: Promise<void> | undefined;
	let greeted = false;
	const deferred: unknown[] = [];
	let deferredBytes = 0;
	let shutting: Promise<void> | undefined;

	/** Closes the connection with `stated`, once; frames sent before it still go out first. */
	function shut(stated: CloseReason): void {
		shutting ??= connection.close(stated);
	}
	const deadline = setTimeout(
		() => shut({ code: POLICY, reason: `No hello was admitted within ${limits.helloMs} ms.` }),
		limits.helloMs,
	);

	const send = answerSender(connection, limits, shut);
	const fail = (
		id: number,
		code: "invalid" | "unauthorized" | "version",
		message: string,
		detail?: SchemaIssue["detail"],
	) => {
		send({ id, error: { code, message, ...(detail === undefined ? {} : { detail }) } });
	};
	const refuse = (id: number, code: "invalid" | "unauthorized" | "version", message: string) => {
		fail(id, code, message);
		shut({ code: POLICY, reason: message });
	};

	async function greet(id: number, version: number, token: string): Promise<void> {
		if (version !== protocolVersion)
			return refuse(id, "version", `This server speaks version ${protocolVersion}.`);
		const named = await Promise.race([options.authenticate(token).catch(() => undefined), ended]);
		if (named === "ended") return;
		if (named === undefined) return refuse(id, "unauthorized", "The token names no principal.");
		principal = named;
		caps.admitted();
		clearTimeout(deadline);
		send({ id, value: protocolVersion });
	}

	function hello(request: Request & HelloFrame): void {
		if (greeting !== undefined) {
			refuse(request.id, "invalid", "Hello was already said.");
			return;
		}
		greeting = greet(request.id, request.version, request.token).finally(() => {
			// Dispatched in the same turn that ends the wait, in the order they came, so no later
			// frame starts before them.
			greeted = true;
			deferredBytes = 0;
			for (const frame of deferred.splice(0)) receive(frame);
		});
		track(settling, greeting);
	}

	/** Holds a frame pipelined behind the pending hello, within the early bounds. */
	function defer(value: unknown): void {
		deferred.push(value);
		deferredBytes += encoder.encode(JSON.stringify(value)).byteLength;
		if (deferred.length > limits.earlyFrames || deferredBytes > limits.earlyBytes) {
			deferred.length = 0;
			shut({ code: POLICY, reason: "Too many frames arrived before hello was answered." });
		}
	}

	function receive(value: unknown): void {
		if (ending.signal.aborted || shutting !== undefined) return;
		const parsed = parseEnvelope(value);
		if ("invalid" in parsed) {
			if (parsed.id !== undefined) fail(parsed.id, "invalid", parsed.invalid, parsed.detail);
			if (parsed.close) shut({ code: POLICY, reason: parsed.invalid });
			return;
		}
		const request = parsed.request;
		if (request.op === "hello") {
			hello(request);
			return;
		}
		if (greeting !== undefined && !greeted) {
			defer(value);
			return;
		}
		if (principal === undefined) {
			fail(request.id, "unauthorized", "Say hello first.");
			return;
		}
		if (request.op === "cancel") {
			send(cancelled(request, open));
		} else if (open.has(request.id)) {
			fail(request.id, "invalid", "That request id is open.");
		} else {
			const controller = new AbortController();
			open.set(request.id, controller);
			const frames = dispatch(options.backend, principal, request, controller.signal, scope);
			track(
				settling,
				sendAnswer(connection, send, request.id, frames).finally(() => {
					open.delete(request.id);
				}),
			);
		}
	}
	connection.onFrame(receive);

	const closed = new Promise<void>((done) => {
		connection.onClose(() => {
			caps.close();
			clearTimeout(deadline);
			deferred.length = 0;
			ending.abort();
			for (const controller of open.values()) controller.abort();
			// A stated close may still be flushing after the handlers settle.
			done(Promise.allSettled([...settling, scope.attachments.detach()]).then(() => shutting));
		});
	});
	return { closed };
}

/** Pulls an answer as the transport takes its frames; a defect must not expose request data. */
async function sendAnswer(
	connection: Connection,
	send: (frame: Response) => boolean,
	id: number,
	frames: AsyncIterable<Response>,
): Promise<void> {
	try {
		for await (const frame of frames) {
			if (!send(frame)) break;
			await connection.ready();
		}
	} catch {
		send({ id, error: { code: "unavailable", message: "Unable to serve the request." } });
	}
}

/** Admission lifts only the small cap; the configured normal cap lasts until close. */
function inboundCaps(
	connection: Connection,
	limits: Pick<ConnectionLimits, "preauthFrameBytes" | "maxFrameBytes">,
): { admitted(): void; close(): void } {
	const preauth = connection.capFrames(limits.preauthFrameBytes, {
		code: POLICY,
		reason: `Frames before authentication are limited to ${limits.preauthFrameBytes} bytes.`,
	});
	const frame = connection.capFrames(limits.maxFrameBytes, {
		code: 1009,
		reason: `frame exceeds ${limits.maxFrameBytes} byte limit`,
	});
	return {
		admitted: preauth,
		close() {
			preauth();
			frame();
		},
	};
}

/**
 * All answers share one cap and accounting, including hello and validation failures. False
 * ends an oversized streamed answer after its replacement error, not the connection.
 */
function answerSender(
	connection: Connection,
	limits: Pick<ConnectionLimits, "maxFrameBytes" | "bufferedBytes">,
	shut: (stated: CloseReason) => void,
): (frame: Response) => boolean {
	return (frame) => {
		const fits = fitsFrame(frame, limits.maxFrameBytes);
		const sent = fits ? frame : tooLarge(frame.id, limits.maxFrameBytes);
		if (!fits && !fitsFrame(sent, limits.maxFrameBytes)) {
			shut({
				code: 1009,
				reason: `The answer does not fit in one frame of ${limits.maxFrameBytes} bytes.`,
			});
			return false;
		}
		if (connection.send(sent) > limits.bufferedBytes)
			shut({
				code: TRY_AGAIN,
				reason: `The reader fell more than ${limits.bufferedBytes} bytes behind.`,
			});
		return fits;
	};
}
