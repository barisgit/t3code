import { type Json, retainedJsonBytes } from "@repo/data";
import {
	cancellableStream,
	type HostDataChange,
	LaggedError,
	type OperationFailure,
	type OperationOutcome,
	type OperationStream,
	type SessionChange,
	type SessionEvent,
	type SignInProgress,
	type UnreadLimits,
	UnreadQueue,
	type WatchItem,
} from "@repo/session-model";
import {
	type ClientFrame,
	type Connection,
	jsonBytes,
	parseResponse,
	RemoteError,
	type Request,
	type Response,
	RunError,
	runFailureOf,
	wireContracts,
} from "@repo/wire";
import { DEFAULT_CLIENT_LIMITS } from "./limits";

/** What one request's reader holds unread: Session events, action output, operation outcomes. */
const UNREAD: UnreadLimits = { items: 256, bytes: 16 * 1024 * 1024 };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A request as a caller writes it; the link numbers it. */
export type Outgoing = DistributiveOmit<Request, "id">;

/** Why the client cannot go on: the connection failed, refused the token, or speaks another version. */
export class ConnectError extends Error {
	readonly reason: "unreachable" | "unauthorized" | "version";

	constructor(reason: ConnectError["reason"], message: string) {
		super(message);
		this.name = "ConnectError";
		this.reason = reason;
	}
}

interface Pending {
	frame(response: Response): void;
	/** The connection ended: `undefined` when this client closed it. */
	closed(error: ConnectError | undefined): void;
}

/** A settled outcome as data, so a result nobody awaits is never an unobserved rejection. */
export type Outcome = { readonly value: unknown } | { readonly error: Error };

/** The value, typed by the caller from the wire's value types (`SessionValue`, `ClientValue`). */
export function unwrap(outcome: Outcome): unknown {
	if ("error" in outcome) throw outcome.error;
	return outcome.value;
}

/** The one place an `error` frame becomes the error a caller sees: a run's failure is a `RunError`. */
function errorOf(response: Response): RemoteError | RunError | LaggedError | undefined {
	if (!("error" in response)) return undefined;
	const { error } = response;
	if (error.code === "run") {
		const run = runFailureOf(error);
		return run ? new RunError(run.item, run.failure) : new RemoteError("invalid", error.message);
	}
	if (error.code === "lagged") return new LaggedError(error.message);
	return new RemoteError(error.code, error.message, error.detail, error);
}

function unavailable(message: string): { readonly failed: OperationFailure } {
	return { failed: { reason: "unavailable", message } };
}

function watchItemOf(response: Response): WatchItem | undefined {
	if ("snapshot" in response) return { snapshot: response.snapshot };
	return "event" in response ? { event: response.event } : undefined;
}

/**
 * Requests and their answers over one connection. Each request has an id; its answers arrive by it.
 * Unread frames are held until the reader takes them. Session streams end with lag if a paused
 * reader falls behind their bound. A stream that is left (a break, its signal) sends a `cancel`.
 */
export class Link {
	readonly #connection: Connection;
	readonly #feedBufferBytes: number;
	readonly #attachments = new Map<string, Set<string>>();

	/** Whether the connection ended; a link never reconnects. */
	get ended(): boolean {
		return this.#closed;
	}

	retain(session: string, attachment: string): () => void {
		const tokens = this.#attachments.get(session) ?? new Set<string>();
		tokens.add(attachment);
		this.#attachments.set(session, tokens);
		return () => {
			tokens.delete(attachment);
			if (tokens.size === 0) this.#attachments.delete(session);
		};
	}

	attachment(session: string): string {
		const token = this.#attachments.get(session)?.values().next().value;
		if (token === undefined) throw new RemoteError("not-found", "This Session is not attached.");
		return token;
	}

	readonly #pending = new Map<number, Pending>();
	#next = 0;
	#closing = false;
	#ended: ConnectError | undefined;
	#closed = false;
	/** Settles when the connection ends: with the error, or `undefined` when this client closed it. */
	readonly #gone: Promise<{ readonly gone: ConnectError | undefined }>;
	#leave: (error: ConnectError | undefined) => void = () => undefined;

	constructor(connection: Connection, feedBufferBytes = DEFAULT_CLIENT_LIMITS.feedBufferBytes) {
		this.#feedBufferBytes = feedBufferBytes;
		this.#gone = new Promise((settle) => {
			this.#leave = (error) => settle({ gone: error });
		});
		this.#connection = connection;
		connection.onFrame((value) => {
			const response = parseResponse(value);
			if (response !== undefined) this.#pending.get(response.id)?.frame(response);
		});
		connection.onClose((reason) => {
			this.#closed = true;
			const error = this.#closing
				? undefined
				: new ConnectError("unreachable", `The connection ended${reason ? `: ${reason}` : ""}.`);
			this.#ended = error ?? new ConnectError("unreachable", "The client is closed.");
			// Before the pending requests, so a wait raced against both sees the connection end.
			this.#leave(error);
			for (const pending of [...this.#pending.values()]) pending.closed(error);
			this.#pending.clear();
			this.#attachments.clear();
		});
	}

	/** Settles when the connection ends: with the error, or `undefined` when this client closed it. */
	get endedWith(): Promise<ConnectError | undefined> {
		return this.#gone.then(({ gone }) => gone);
	}

	#open(frame: Outgoing, pending: Pending): number | ConnectError {
		if (this.#closed)
			return this.#ended ?? new ConnectError("unreachable", "The client is closed.");
		this.#next += 1;
		const id = this.#next;
		this.#pending.set(id, pending);
		// Optional undefined arguments mean omission; an array would encode them as null.
		const args = "args" in frame ? frame.args : undefined;
		let length = args?.length ?? 0;
		if (length > 0 && args?.[length - 1] === undefined && "args" in frame) {
			const name = frame.op === "session" ? (`session.${frame.method}` as const) : frame.op;
			const minimum = wireContracts[name].minimumArguments;
			while (length > minimum && args?.[length - 1] === undefined) length -= 1;
		}
		const sent =
			args === undefined || length === args.length
				? frame
				: { ...frame, args: args.slice(0, length) };
		this.#connection.send({ ...sent, id } as Request);
		return id;
	}

	/** One request answered by one value. Never rejects: the outcome is data. */
	outcome(frame: Outgoing): Promise<Outcome> {
		return new Promise((settle) => {
			const id = this.#open(frame, {
				frame: (response) => {
					this.#pending.delete(response.id);
					const error = errorOf(response);
					if (error) return settle({ error });
					if ("value" in response) return settle({ value: response.value });
					settle({ error: new RemoteError("invalid", "A value was expected.") });
				},
				closed: (error) =>
					settle({ error: error ?? new ConnectError("unreachable", "The client is closed.") }),
			});
			if (typeof id !== "number") settle({ error: id });
		});
	}

	async call(frame: Outgoing): Promise<unknown> {
		return unwrap(await this.outcome(frame));
	}

	/** Asks the server to stop a stream; its own answer says nothing new and is dropped. */
	#cancel(stream: number): void {
		if (this.#closed) return;
		this.#open({ op: "cancel", stream }, { frame: (r) => this.#pending.delete(r.id), closed() {} });
	}

	/**
	 * Waits for `admission` unless the reader stops first: `true` to go on, `false` when `signal`
	 * aborted or this client closed. A refused admission or a lost connection throws.
	 */
	async #admitted(admission: Promise<Outcome>, signal?: AbortSignal): Promise<boolean> {
		let stop: () => void = () => undefined;
		const stopped = new Promise<"stopped">((wake) => {
			stop = () => wake("stopped");
		});
		if (signal?.aborted) stop();
		signal?.addEventListener("abort", stop, { once: true });
		try {
			const first = await Promise.race([this.#gone, stopped, admission]);
			if (first === "stopped") return false;
			if ("gone" in first) {
				if (first.gone) throw first.gone;
				return false;
			}
			unwrap(first);
			return true;
		} finally {
			signal?.removeEventListener("abort", stop);
		}
	}

	/** A stream of a Session's or a Submission's events (`#stream`). */
	events(
		frame: Outgoing,
		signal?: AbortSignal,
		admission?: Promise<Outcome>,
	): AsyncGenerator<SessionEvent> {
		return this.#stream(
			frame,
			(r) => ("event" in r ? r.event : undefined),
			signal,
			admission,
			"session",
		);
	}

	/** A watch's items (`#stream`): the snapshot frame, if any, then the events. */
	watch(frame: Outgoing, signal: AbortSignal): AsyncGenerator<WatchItem> {
		return this.#stream(frame, watchItemOf, signal, undefined, "session");
	}

	/**
	 * The change feed's items (`#stream`), resumable by listing again: it holds at most
	 * its configured byte budget for a reader that pauses, then one reset at the latest cursor.
	 */
	changes(
		frame: Extract<ClientFrame, { op: "sessions.changes" }>,
		signal: AbortSignal,
	): AsyncGenerator<SessionChange>;
	changes(
		frame: Extract<ClientFrame, { op: "host.watch" }>,
		signal: AbortSignal,
	): AsyncGenerator<HostDataChange>;
	changes(frame: Outgoing, signal: AbortSignal): AsyncGenerator<SessionChange | HostDataChange> {
		return this.#stream(
			frame,
			(r) => ("change" in r && "cursor" in r.change ? r.change : undefined),
			signal,
			undefined,
			{ bytes: this.#feedBufferBytes, reset: (latest) => ({ reset: true, cursor: latest.cursor }) },
		);
	}

	/** A sign-in uses change frames, but has no cursor or recovery after cancellation. */
	signIn(
		frame: Extract<ClientFrame, { op: "accounts.signIn" }>,
		signal?: AbortSignal,
	): AsyncIterable<SignInProgress> {
		return {
			[Symbol.asyncIterator]: () => {
				const leaving = new AbortController();
				const stop =
					signal === undefined ? leaving.signal : AbortSignal.any([signal, leaving.signal]);
				const reader = this.#stream(
					frame,
					(response) =>
						"change" in response && "flowId" in response.change ? response.change : undefined,
					stop,
				);
				return {
					next: () => (stop.aborted ? reader.return(undefined) : reader.next()),
					return: () => {
						// `return()` on a generator waits for its pending read. Wake that read first.
						leaving.abort();
						return reader.return(undefined);
					},
				};
			},
		};
	}

	/**
	 * A stream of the items `take` reads from its frames, opened on the first read and, with
	 * `admission`, once it is admitted. It ends at `end`, when `signal` aborts or the reader leaves
	 * (both send a `cancel`), or quietly when this client closes; an error frame, a refused admission
	 * or a lost connection throws after the items received before it.
	 *
	 * A `resumable` stream is one a reader recovers by reading again from a later point: it holds at
	 * most `bytes` of items, counted as a frame is (`jsonBytes`), and past it drops what it holds for one `reset(latest)`,
	 * which each later item moves on to its own cursor until the reader takes it. An abort cancels
	 * the request at once; a resumable stream drops held items, and other streams drain only the
	 * items already held. A Session stream that exceeds its budget cancels upstream at once, then
	 * reports lag after its accepted prefix, so replay that outpaces the reader still advances.
	 */
	async *#stream<T>(
		frame: Outgoing,
		take: (response: Response) => T | undefined,
		signal?: AbortSignal,
		admission?: Promise<Outcome>,
		bound?: "session" | { readonly bytes: number; reset(latest: T): T },
	): AsyncGenerator<T> {
		if (admission !== undefined && !(await this.#admitted(admission, signal))) return;
		const queue: { readonly item: T; readonly size: number }[] = [];
		let held = 0;
		// Set while the queue is only the reset an overflow left, which the reader has not taken.
		let overflowed = false;
		const resumable = typeof bound === "object" ? bound : undefined;
		const hold = (item: T, size: number) => {
			queue.push({ item, size });
			held += size;
		};
		const accept = (item: T): boolean => {
			let size = 0;
			if (bound === "session") size = retainedJsonBytes(item, Infinity);
			else if (resumable !== undefined) size = jsonBytes(item);
			// Accept one item even if a transport permits a frame larger than this budget.
			if (
				bound === "session" &&
				(!Number.isFinite(size) ||
					queue.length >= UNREAD.items ||
					(queue.length > 0 && held + size > UNREAD.bytes))
			)
				return false;
			if (!overflowed) hold(item, size);
			if (resumable !== undefined && (overflowed || held > resumable.bytes)) {
				queue.length = 0;
				held = 0;
				const reset = resumable.reset(item);
				hold(reset, jsonBytes(reset));
				overflowed = true;
			}
			return true;
		};
		let end: { readonly error?: Error } | undefined;
		let wake: () => void = () => undefined;
		const id = this.#open(frame, {
			frame: (response) => {
				const item = take(response);
				if (item === undefined) {
					const error = errorOf(response);
					end = error ? { error } : {};
					if (error || "end" in response) this.#pending.delete(response.id);
				} else if (!accept(item)) {
					end = { error: new LaggedError() };
					if (this.#pending.delete(response.id)) this.#cancel(response.id);
				}
				wake();
			},
			closed(error) {
				end = error ? { error } : {};
				wake();
			},
		});
		if (typeof id !== "number") throw id;
		const stop = () => {
			if (resumable !== undefined) {
				queue.length = 0;
				held = 0;
			}
			if (this.#pending.delete(id)) this.#cancel(id);
			end ??= {};
			wake();
		};
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) stop();
		try {
			for (;;) {
				const next = queue.shift();
				if (next !== undefined) {
					held -= next.size;
					overflowed = false;
					yield next.item;
					continue;
				}
				if (end !== undefined) {
					if (end.error) throw end.error;
					return;
				}
				await new Promise<void>((done) => {
					wake = done;
				});
			}
		} finally {
			signal?.removeEventListener("abort", stop);
			if (this.#pending.delete(id)) this.#cancel(id);
		}
	}

	/**
	 * An action's run: output frames, then its result, sent at once. Leaving the output or aborting
	 * `signal` sends a `cancel`, which stops the output and not the result. The output ends quietly
	 * when this client closes; a lost connection or a failed run throws after what was written. A
	 * reader that falls behind, here or on the host (a `lagged` frame), gets what was held, then
	 * `LaggedError`; past this bound the output is cancelled at once, and the result still arrives.
	 */
	output(
		frame: Outgoing,
		signal?: AbortSignal,
	): { readonly output: AsyncIterable<string>; readonly outcome: Promise<Outcome> } {
		const written = new UnreadQueue<string>(UNREAD);
		let lagged = false;
		let finished: { readonly outcome: Outcome; readonly quiet: boolean } | undefined;
		let left = false;
		let wake: () => void = () => undefined;
		let settle: (outcome: Outcome) => void = () => undefined;
		const outcome = new Promise<Outcome>((done) => {
			settle = done;
		});
		const finish = (result: Outcome, quiet = false) => {
			finished = { outcome: result, quiet };
			settle(result);
			wake();
		};
		const id = this.#open(frame, {
			frame: (response) => {
				if ("output" in response) {
					if (left || lagged) return;
					if (!written.push(response.output)) {
						lagged = true;
						// Only the output stops; the result still arrives on the same request.
						this.#cancel(response.id);
					}
					return wake();
				}
				if ("lagged" in response) {
					lagged = true;
					return wake();
				}
				this.#pending.delete(response.id);
				const error = errorOf(response);
				finish(error ? { error } : { value: "value" in response ? response.value : null });
			},
			closed: (error) =>
				finish(
					{ error: error ?? new ConnectError("unreachable", "The client is closed.") },
					!error,
				),
		});
		if (typeof id !== "number") finish({ error: id });
		// Once: the reader no longer wants output. The result still arrives on the same request.
		const leave = () => {
			if (left) return;
			left = true;
			written.clear();
			// After lag the output was already cancelled, here or by the host.
			if (typeof id === "number" && finished === undefined && !lagged) this.#cancel(id);
			wake();
		};
		if (signal?.aborted) leave();
		else signal?.addEventListener("abort", leave, { once: true });

		async function* read(): AsyncGenerator<string> {
			try {
				while (!left) {
					const next = written.shift();
					if (next !== undefined) {
						yield next;
						continue;
					}
					if (lagged) throw new LaggedError("The action's output exceeded its unread limit.");
					if (finished !== undefined) {
						if ("error" in finished.outcome && !finished.quiet) throw finished.outcome.error;
						return;
					}
					await new Promise<void>((done) => {
						wake = done;
					});
				}
			} finally {
				signal?.removeEventListener("abort", leave);
				leave();
			}
		}
		return { output: read(), outcome };
	}

	/**
	 * An extension operation's answer, resolved on its first frame: a `value` is the outcome, and
	 * `opened` gives `{ value }`, a stream of the `outcome` frames that follow until `end`. Before
	 * the first frame an `error` frame or a lost connection rejects, as for any request; aborting
	 * `signal` then sends a `cancel` and resolves `unavailable`. The stream never throws: an `error`
	 * frame or a lost connection is its last item, `{ failed: unavailable }`, and this client's
	 * close ends it quietly. Leaving it or aborting `signal` sends a `cancel` and ends it at once.
	 * A reader that falls behind gets what was held, then `{ failed: lagged }`; the request is
	 * cancelled once the bound is passed.
	 */
	operation(
		frame: Outgoing,
		signal?: AbortSignal,
	): Promise<OperationOutcome<Json | OperationStream<Json>>> {
		const queue = new UnreadQueue<OperationOutcome<Json>>(UNREAD);
		/** The stream's last item, given after the queue: why it failed. */
		let last: OperationOutcome<Json> | undefined;
		let opened = false;
		let ended = false;
		/** Wakes the read waiting for a frame; the stream runs one read at a time. */
		let wake: () => void = () => undefined;
		const { promise, resolve, reject } =
			Promise.withResolvers<OperationOutcome<Json | OperationStream<Json>>>();
		const finish = (final?: OperationOutcome<Json>) => {
			if (!ended) last = final;
			ended = true;
			wake();
		};
		const id = this.#open(frame, {
			frame: (response) => {
				if (opened) {
					if (!("outcome" in response)) {
						this.#pending.delete(response.id);
						// Ended: the reader checks `signal` itself, so an unread stream holds no listener.
						signal?.removeEventListener("abort", stop);
						const error = errorOf(response);
						finish(error && unavailable(error.message));
					} else if (!queue.push(response.outcome)) {
						if (this.#pending.delete(response.id)) this.#cancel(response.id);
						signal?.removeEventListener("abort", stop);
						finish({ failed: { reason: "lagged", message: "The operation's stream lagged." } });
					}
					return wake();
				}
				if ("opened" in response) {
					opened = true;
					return resolve({ value: read() });
				}
				this.#pending.delete(response.id);
				signal?.removeEventListener("abort", stop);
				const error = errorOf(response);
				if (error) return reject(error);
				if ("value" in response)
					return resolve(response.value as OperationOutcome<Json | OperationStream<Json>>);
				reject(new RemoteError("invalid", "An outcome was expected."));
			},
			closed: (error) => {
				signal?.removeEventListener("abort", stop);
				if (!opened)
					return reject(error ?? new ConnectError("unreachable", "The client is closed."));
				finish(error && unavailable(error.message));
			},
		});
		const stop = () => {
			queue.clear();
			if (typeof id === "number" && this.#pending.delete(id)) this.#cancel(id);
			if (!opened) resolve(unavailable("The call was cancelled before it answered."));
			finish();
		};
		if (typeof id !== "number") reject(id);
		else if (signal?.aborted) stop();
		else signal?.addEventListener("abort", stop, { once: true });

		// Leaving the stream, read or not and mid-read too, cancels it at once.
		let left = false;
		const leave = async () => {
			left = true;
			signal?.removeEventListener("abort", stop);
			stop();
		};
		const read = () =>
			cancellableStream<OperationOutcome<Json>>({
				next: async () => {
					while (!signal?.aborted && !left) {
						let next = queue.shift();
						if (next === undefined && ended) [next, last] = [last, undefined];
						if (next !== undefined) {
							if ("failed" in next) await leave();
							return { done: false, value: next };
						}
						if (ended) break;
						await new Promise<void>((done) => {
							wake = done;
						});
					}
					await leave();
					return { done: true, value: undefined };
				},
				cancel: leave,
			});
		return promise;
	}

	async close(): Promise<void> {
		this.#closing = true;
		await this.#connection.close();
	}
}
