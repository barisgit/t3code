import {
	type AppObserveResult,
	type CommandCatalogDelta,
	type CommandObserveResult,
	type FiniteOperationName,
	type HelloResult,
	type OperationMap,
	PROTOCOL_FEATURES,
	PROTOCOL_VERSION,
	type ProtocolError,
	type ProtocolFeature,
	peerSupports,
	SESSION_MOVED_CLOSE,
	type SessionObserveResult,
	WORKER_LOST_CLOSE,
} from "@repo/protocol";
import type { Frame } from "./frames";
import type { FramedConnection } from "./transport";

/** A finite request the App answered with a protocol error, carried in `error`. */
export class ProtocolRequestError extends Error {
	readonly error: ProtocolError;

	constructor(error: ProtocolError) {
		super(`${error.code}: ${error.message}`);
		this.name = "ProtocolRequestError";
		this.error = error;
	}
}

/**
 * The App negotiated a protocol version this client does not speak. A protocol error, so a
 * frontend that shows request failures shows this one too, on a Session route as on `home`.
 */
export class NegotiationError extends ProtocolRequestError {
	readonly appVersion: number;

	constructor(appVersion: number) {
		super({
			code: "unsupported_operation",
			message: `app negotiated unsupported protocol version ${appVersion}; this client speaks ${PROTOCOL_VERSION}`,
		});
		this.name = "NegotiationError";
		this.appVersion = appVersion;
	}
}

/**
 * A peer of this client's protocol major that lacks a behavior the client needs, because its hello
 * reported a minor below the one that introduced it: the worker of a Session runs an older build
 * than this client. Raised where the client cannot go on without the behavior.
 */
export class PeerOutdatedError extends ProtocolRequestError {
	constructor(feature: ProtocolFeature, peerMinor: number) {
		const { label, minor } = PROTOCOL_FEATURES[feature];
		super({
			code: "unsupported_operation",
			message: `The worker serving this Session runs an older build (protocol ${PROTOCOL_VERSION}.${peerMinor}, ${label} needs ${PROTOCOL_VERSION}.${minor}). Open the Session from that build, or stop the host's supervisor so a newer one starts.`,
		});
		this.name = "PeerOutdatedError";
	}
}

/** The connection closed: it rejects requests pending then or made later, and fails observations. */
export class ConnectionClosedError extends Error {
	constructor(reason?: string) {
		super(reason === undefined ? "connection closed" : `connection closed: ${reason}`);
		this.name = "ConnectionClosedError";
	}
}

/**
 * The host lost the worker that served this connection, or moved the Session it was opened for,
 * and the client is opening a new connection for the same route: the requests in flight failed,
 * and a `session.send` among them may have been delivered. An observation that fails with it must
 * be treated as `reset_required`.
 */
export class ConnectionRestartedError extends ConnectionClosedError {
	constructor() {
		super(WORKER_LOST_CLOSE.reason);
		this.name = "ConnectionRestartedError";
	}
}

/**
 * A `session.send` was in flight when the host lost its worker. The worker may have appended the
 * message before it was lost, so the message may already have been delivered, and the connection
 * never sends it again: only the caller can check the transcript and decide.
 */
export class SendInterruptedError extends ConnectionRestartedError {
	constructor() {
		super();
		this.name = "SendInterruptedError";
		this.message =
			"The host restarted while the message was being sent; it may already have been delivered, and it was not sent again";
	}
}

/**
 * How a connection replaces its link after the host closed it with `WORKER_LOST_CLOSE` or
 * `SESSION_MOVED_CLOSE`: `open` returns the new link,
 * and `restore` repeats the handshake (hello, launch) on it. `restore` may use only the `request`
 * it is given, since the connection holds every other request until it returns.
 */
export interface Reconnection {
	readonly open: () => Promise<FramedConnection>;
	readonly restore: (handshake: Handshake) => Promise<void>;
}

/**
 * How an open observation completes when its connection is replaced after a worker loss: as a
 * `reset_required`, since the new worker knows no subscription of the old one. Consumers compare
 * it by identity where they must tell it from a reset the host sent: the lease of such an
 * attachment belonged to the lost connection, and the new one refuses to detach it.
 */
export const RESET_AFTER_RESTART = { type: "reset_required" } as const;

/** What the peer of one link reported in its hello; before a hello nothing is assumed. */
export interface NegotiatedPeer {
	/** The minor the hello reported; absent means zero. */
	readonly minor: number;
	supports(feature: ProtocolFeature): boolean;
}

/** The input of a request built for a {@link NegotiatedPeer}, and how to refuse that peer's answer. */
export interface NegotiatedRequest<TOperation extends FiniteOperationName> {
	readonly input: OperationMap[TOperation]["input"];
	readonly accept?: (result: OperationMap[TOperation]["result"]) => void;
}

/** The requests a {@link Reconnection} may make on the new link before the connection is open again. */
export interface Handshake {
	readonly hello: Connection["hello"];
	readonly request: Connection["request"];
}

export interface ObservationStream<TEnvelope, TResult> extends AsyncIterable<TEnvelope> {
	readonly completion: Promise<TResult>;
	/** Stop consuming without concluding the server-side observation vocabulary. */
	cancel(): void;
}

interface PendingRequest {
	readonly op: FiniteOperationName;
	readonly resolve: (result: unknown) => void;
	readonly reject: (error: Error) => void;
}

interface PendingStream {
	readonly push: (envelope: unknown) => void;
	readonly end: (result: unknown) => void;
	readonly fail: (error: Error) => void;
	opened: boolean;
	readonly onOpen: () => void;
}

/** Negotiated protocol contract, including optional additive revision discovery. */
export type HelloOutcome = HelloResult;

/**
 * Correlated request/stream layer over one framed connection. `hello()` must
 * complete before any other call; `Client` owns that ordering.
 */
export class Connection {
	#link: FramedConnection;
	readonly #reconnection: Reconnection | undefined;
	/** Set while a lost worker's connection is being replaced; requests wait for it. */
	#restoring: Promise<void> | undefined;
	readonly #pending = new Map<string, PendingRequest>();
	readonly #streams = new Map<string, PendingStream>();
	#counter = 0;
	readonly #closeListeners = new Set<(reason?: string) => void>();
	readonly #restartListeners = new Set<() => void>();
	/**
	 * What the peer of the current link reported in its hello; undefined until it does. A replaced
	 * link may reach a worker of another build, so it is cleared with the link.
	 */
	#hello: HelloOutcome | undefined;
	#closed: ConnectionClosedError | undefined;
	#closeReason: string | undefined;

	constructor(link: FramedConnection, reconnection?: Reconnection) {
		this.#reconnection = reconnection;
		this.#link = link;
		this.#listen(link);
	}

	/** The largest frame the current link accepts, when it enforces one; see {@link FramedConnection}. */
	get maxFrameBytes(): number | undefined {
		return this.#link.maxFrameBytes;
	}

	/** Handles `link`'s frames and close for as long as it is the connection's current link. */
	#listen(link: FramedConnection): void {
		link.onFrame((frame) => {
			if (link === this.#link) this.#onFrame(frame);
		});
		link.onClose((reason) => {
			if (link === this.#link) this.#onLinkClose(reason);
		});
	}

	/** Delivered after pending work fails; retained for late lifecycle consumers. */
	onClose(listener: (reason?: string) => void): () => void {
		this.#closeListeners.add(listener);
		if (this.#closed !== undefined) listener(this.#closeReason);
		return () => this.#closeListeners.delete(listener);
	}

	/**
	 * Runs when the host lost its worker, before any stream or request of the lost link fails, so a
	 * listener knows the failures that follow come from the restart.
	 */
	onRestart(listener: () => void): () => void {
		this.#restartListeners.add(listener);
		return () => this.#restartListeners.delete(listener);
	}

	get closed(): boolean {
		return this.#closed !== undefined;
	}

	/** Diagnostics: outstanding finite requests awaiting a response. */
	get pendingCount(): number {
		return this.#pending.size;
	}

	async hello(options: {
		readonly capabilities?: readonly string[];
		readonly client?: { readonly name: string; readonly version: string };
	}): Promise<HelloOutcome> {
		const result = await this.#send("app.hello", {
			proposedVersion: PROTOCOL_VERSION,
			capabilities: options.capabilities ?? [],
			...(options.client === undefined ? {} : { client: options.client }),
		});

		if (result.version !== PROTOCOL_VERSION) throw new NegotiationError(result.version);
		this.#hello = {
			version: result.version,
			...(result.minor === undefined ? {} : { minor: result.minor }),
			capabilities: result.capabilities,
			// What the connection may do, so a frontend omits the controls it cannot use.
			...(result.scopes === undefined ? {} : { scopes: result.scopes }),
		};
		return this.#hello;
	}

	request<TOperation extends FiniteOperationName>(
		op: TOperation,
		input: OperationMap[TOperation]["input"],
		written?: PromiseWithResolvers<void>,
	): Promise<OperationMap[TOperation]["result"]> {
		// Not async: the common path takes no extra turn, which callers' ordering relies on.
		if (this.#restoring !== undefined)
			return this.#restoring.then(() => this.#send(op, input, written));
		return this.#send(op, input, written);
	}

	/**
	 * A request whose input depends on what the peer implements, and whose answer is checked against
	 * the same peer. `plan` runs when the request is sent, after any replacement link's handshake,
	 * and receives the peer of the link that carries it; sampling the peer earlier would straddle a
	 * replacement that reaches a worker of another build. `accept` throws to refuse the answer.
	 */
	requestNegotiated<TOperation extends FiniteOperationName>(
		op: TOperation,
		plan: (peer: NegotiatedPeer) => NegotiatedRequest<TOperation>,
		written?: PromiseWithResolvers<void>,
	): Promise<OperationMap[TOperation]["result"]> {
		const send = (): Promise<OperationMap[TOperation]["result"]> => {
			const { input, accept } = plan(this.peer());
			return this.#send(op, input, written).then((result) => {
				accept?.(result);
				return result;
			});
		};
		if (this.#restoring !== undefined) return this.#restoring.then(send);
		return send();
	}

	/** What the peer of the current link reported in its hello; a peer that has not is minor zero. */
	peer(): NegotiatedPeer {
		const minor = this.#hello?.minor ?? 0;
		return { minor, supports: (feature) => peerSupports({ minor }, feature) };
	}

	#send<TOperation extends FiniteOperationName>(
		op: TOperation,
		input: OperationMap[TOperation]["input"],
		written?: PromiseWithResolvers<void>,
	): Promise<OperationMap[TOperation]["result"]> {
		if (this.#closed !== undefined) return Promise.reject(this.#closed);
		if (op === "items.answer") {
			const { answers } = input as OperationMap["items.answer"]["input"];
			if (
				answers.some(({ answer }) => "images" in answer && (answer.images?.length ?? 0) > 0) &&
				!this.peer().supports("itemAnswerImages")
			)
				return Promise.reject(new PeerOutdatedError("itemAnswerImages", this.peer().minor));
		}
		if (
			op === "session.withdrawQueued" &&
			(input as OperationMap["session.withdrawQueued"]["input"]).userOnly === true &&
			!this.peer().supports("userOnlyWithdrawal")
		)
			return Promise.reject(new PeerOutdatedError("userOnlyWithdrawal", this.peer().minor));
		const id = this.#nextId();
		return new Promise((resolve, reject) => {
			this.#pending.set(id, { op, resolve: resolve as (result: unknown) => void, reject });
			try {
				this.#link.send({ t: "req", id, op, input });
				written?.resolve();
			} catch (error) {
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	observeSession(input: OperationMap["session.observe"]["input"]) {
		return this.#observe<unknown, SessionObserveResult>("session.observe", input);
	}

	observeApp(input: OperationMap["app.observe"]["input"]) {
		return this.#observe<unknown, AppObserveResult>("app.observe", input);
	}

	observeCommands(input: OperationMap["command.observe"]["input"]) {
		return this.#observe<CommandCatalogDelta, CommandObserveResult>("command.observe", input);
	}

	async close(): Promise<void> {
		await this.#link.close();
		this.#onClose();
	}

	/**
	 * A close that names a lost worker or a moved Session replaces the link instead of ending the connection: what was
	 * in flight fails with {@link ConnectionRestartedError}, and the handshake is repeated on a new
	 * link before anything else is sent. Any other close, or a failed replacement, ends it for good.
	 */
	#onLinkClose(reason: string | undefined): void {
		const reconnection = this.#reconnection;
		if (
			(reason !== WORKER_LOST_CLOSE.reason && reason !== SESSION_MOVED_CLOSE.reason) ||
			reconnection === undefined ||
			this.#closed !== undefined
		) {
			this.#onClose(reason);
			return;
		}
		for (const listener of [...this.#restartListeners]) listener();
		this.#failInFlight(new ConnectionRestartedError());
		// A worker lost again while the handshake runs fails that handshake, which retries it.
		if (this.#restoring !== undefined) return;
		const restoring: Promise<void> = this.#restore(reconnection)
			.catch((error: unknown) => {
				this.#onClose(error instanceof Error ? error.message : String(error));
			})
			.then(() => {
				if (this.#restoring === restoring) this.#restoring = undefined;
			});
		this.#restoring = restoring;
	}

	async #restore(reconnection: Reconnection): Promise<void> {
		for (;;) {
			const link = await reconnection.open();
			if (this.#closed !== undefined) {
				await link.close().catch(() => undefined);
				return;
			}
			this.#link = link;
			this.#hello = undefined;
			this.#listen(link);
			try {
				await reconnection.restore({
					hello: (options) => this.hello(options),
					request: (op, input) => this.#send(op, input),
				});
				return;
			} catch (error) {
				// The supervisor ends a worker that keeps failing, and then refuses `open`.
				if (!(error instanceof ConnectionRestartedError)) throw error;
			}
		}
	}

	#observe<TEnvelope, TResult>(
		op: "session.observe" | "app.observe" | "command.observe",
		input: unknown,
	): Promise<ObservationStream<TEnvelope, TResult>> {
		if (this.#restoring !== undefined)
			return this.#restoring.then(() => this.#observe<TEnvelope, TResult>(op, input));
		if (this.#closed !== undefined) return Promise.reject(this.#closed);

		const id = this.#nextId();
		const queue: TEnvelope[] = [];
		let waiter: ((result: IteratorResult<TEnvelope, undefined>) => void) | undefined;
		let terminal: { done: true } | undefined;
		let cancelled = false;
		let resolveCompletion: (result: TResult) => void = () => undefined;
		let rejectCompletion: (error: Error) => void = () => undefined;

		const completion = new Promise<TResult>((resolve, reject) => {
			resolveCompletion = resolve;
			rejectCompletion = reject;
		});

		// Callers that only iterate the stream may never await completion; mark it handled so a
		// failure does not surface as an unhandled rejection.
		completion.catch(() => undefined);

		const finish = (): void => {
			terminal = { done: true };
			waiter?.({ done: true, value: undefined });
			waiter = undefined;
		};

		const stream: ObservationStream<TEnvelope, TResult> = {
			completion,
			cancel: () => {
				cancelled = true;
				finish();
			},
			[Symbol.asyncIterator]: () => ({
				next: (): Promise<IteratorResult<TEnvelope, undefined>> => {
					const envelope = queue.shift();
					if (envelope !== undefined) return Promise.resolve({ done: false, value: envelope });
					if (terminal !== undefined) return Promise.resolve({ done: true, value: undefined });
					return new Promise((resolve) => {
						waiter = resolve;
					});
				},
			}),
		};

		return new Promise((resolve, reject) => {
			const entry: PendingStream = {
				opened: false,
				onOpen: () => resolve(stream),

				push: (envelope) => {
					if (cancelled) return;
					const typed = envelope as TEnvelope;
					if (waiter !== undefined) {
						const resolveNext = waiter;
						waiter = undefined;
						resolveNext({ done: false, value: typed });
						return;
					}
					queue.push(typed);
				},

				end: (result) => {
					this.#streams.delete(id);
					if (!entry.opened) {
						// a stream must open before it ends; reject rather than hang
						reject(new Error("observation ended before it opened"));
						return;
					}
					resolveCompletion(result as TResult);
					finish();
				},

				fail: (error) => {
					this.#streams.delete(id);
					if (!entry.opened) {
						reject(error);
						return;
					}
					rejectCompletion(error);
					finish();
				},
			};

			this.#streams.set(id, entry);

			try {
				this.#link.send({ t: "req", id, op, input });
			} catch (error) {
				this.#streams.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	#onFrame(frame: Frame): void {
		if (frame.t === "req") return;
		const stream = this.#streams.get(frame.id);
		if (stream !== undefined) {
			switch (frame.t) {
				case "open":
					stream.opened = true;
					stream.onOpen();
					return;
				case "ev":
					stream.push(frame.envelope);
					return;
				case "end":
					stream.end(frame.result);
					return;
				case "err":
					stream.fail(new ProtocolRequestError(frame.error));
					return;
				case "res":
					// Only finite requests receive `res`, and their ids never name a stream.
					return;
				default:
					ignoreUnknownFrame(frame);
					return;
			}
		}

		const pending = this.#pending.get(frame.id);
		if (pending === undefined) return;
		this.#pending.delete(frame.id);
		if (frame.t === "res") pending.resolve(frame.result);
		else if (frame.t === "err") pending.reject(new ProtocolRequestError(frame.error));
	}

	#failInFlight(error: ConnectionClosedError): void {
		for (const pending of this.#pending.values()) {
			// A restart cannot say whether a send reached the worker's log; no other request has that doubt.
			const doubt = error instanceof ConnectionRestartedError && pending.op === "session.send";
			pending.reject(doubt ? new SendInterruptedError() : error);
		}
		this.#pending.clear();
		for (const stream of this.#streams.values()) {
			if (error instanceof ConnectionRestartedError && stream.opened)
				stream.end(RESET_AFTER_RESTART);
			else stream.fail(error);
		}
		this.#streams.clear();
	}

	#onClose(reason?: string): void {
		if (this.#closed !== undefined) return;
		this.#closed = new ConnectionClosedError(reason);
		this.#closeReason = reason;
		this.#failInFlight(this.#closed);
		for (const listener of this.#closeListeners) listener(reason);
		this.#closeListeners.clear();
	}

	#nextId(): string {
		this.#counter += 1;
		return `c${this.#counter}`;
	}
}

/**
 * A frame tag the protocol adds must be handled in `Connection.#onFrame` before it compiles; an
 * unknown tag arriving at run time is ignored.
 */
function ignoreUnknownFrame(_frame: never): void {
	// Intentionally empty: the parameter type is the exhaustiveness check.
}
