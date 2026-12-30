import type { Json } from "@repo/data";
import {
	type EnvironmentVariables,
	type HostDataChange,
	LaggedError,
	type OperationOutcome,
	type OperationStream,
	type SessionChange,
	type SessionEvent,
	type SignInProgress,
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
	wireContracts,
} from "@repo/wire";
import { operation, output } from "./action-streams";
import { DEFAULT_CLIENT_LIMITS } from "./limits";
import {
	ConnectError,
	errorOf,
	type Outcome,
	type Outgoing,
	type Pending,
	type Requests,
	UNREAD,
	unwrap,
} from "./request";

function watchItemOf(response: Response): WatchItem | undefined {
	if ("snapshot" in response) return { snapshot: response.snapshot };
	return "event" in response ? { event: response.event } : undefined;
}

/** What a client declares for each Session it opens, and who is told of the first refusal. */
export interface Declaration {
	readonly variables: EnvironmentVariables | null;
	refused?(error: RemoteError): void;
}

/**
 * Requests and their answers over one connection. Each request has an id; its answers arrive by it.
 * Unread frames are held until the reader takes them. Session streams end with lag if a paused
 * reader falls behind their bound. A stream that is left (a break, its signal) sends a `cancel`.
 */
export class Link {
	readonly #connection: Connection;
	readonly #feedBufferBytes: number;
	readonly #declaration: Declaration | undefined;
	#refused = false;
	readonly #attachments = new Map<string, Set<string>>();
	/** What the action and operation streams use of this link. */
	readonly #requests: Requests = {
		open: (frame, pending) => this.#open(frame, pending),
		drop: (id) => this.#pending.delete(id),
		cancel: (id) => this.#cancel(id),
	};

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

	constructor(
		connection: Connection,
		feedBufferBytes = DEFAULT_CLIENT_LIMITS.feedBufferBytes,
		declaration?: Declaration,
	) {
		this.#feedBufferBytes = feedBufferBytes;
		this.#declaration = declaration;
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

	/**
	 * Declares this client's environment, if it has a declaration, for a Session it just attached,
	 * so an input sent after runs in it. A server that refuses it, one that does not know the
	 * operation included, still serves the Session: the first refusal is reported, once.
	 */
	async declare(session: string, attachment: string): Promise<void> {
		if (this.#declaration === undefined) return;
		const { variables } = this.#declaration;
		const outcome = await this.outcome({
			op: "sessions.environment",
			attachment,
			args: [{ session, variables }],
		});
		if (!("error" in outcome)) return;
		if (!(outcome.error instanceof RemoteError)) throw outcome.error;
		if (this.#refused) return;
		this.#refused = true;
		this.#declaration.refused?.(outcome.error);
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
			"lag",
		);
	}

	/** A watch's items (`#stream`): the snapshot frame, if any, then the events. */
	watch(frame: Outgoing, signal: AbortSignal): AsyncGenerator<WatchItem> {
		return this.#stream(frame, watchItemOf, signal, undefined, "lag");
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
					undefined,
					"lag",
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
	 * items already held. Any other stream that exceeds `UNREAD` cancels upstream at once, then
	 * reports lag after its accepted prefix, so replay that outpaces the reader still advances.
	 */
	async *#stream<T>(
		frame: Outgoing,
		take: (response: Response) => T | undefined,
		signal: AbortSignal | undefined,
		admission: Promise<Outcome> | undefined,
		bound: "lag" | { readonly bytes: number; reset(latest: T): T },
	): AsyncGenerator<T> {
		if (admission !== undefined && !(await this.#admitted(admission, signal))) return;
		const resumable = bound === "lag" ? undefined : bound;
		const queue = resumable
			? new UnreadQueue<T>({ items: Number.POSITIVE_INFINITY, bytes: resumable.bytes }, jsonBytes)
			: new UnreadQueue<T>(UNREAD);
		// Set while the queue is only the reset an overflow left, which the reader has not taken.
		let overflowed = false;
		const accept = (item: T): boolean => {
			if (resumable === undefined) return queue.push(item);
			// Accept one item even if a transport permits a frame larger than this budget.
			if (
				!overflowed &&
				(queue.length > 0 || jsonBytes(item) <= resumable.bytes) &&
				queue.push(item)
			)
				return true;
			queue.clear();
			queue.push(resumable.reset(item));
			overflowed = true;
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
			if (resumable !== undefined) queue.clear();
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
					overflowed = false;
					yield next;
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

	/** An action's run: its output and its result (`output`). */
	output(
		frame: Outgoing,
		signal?: AbortSignal,
	): { readonly output: AsyncIterable<string>; readonly outcome: Promise<Outcome> } {
		return output(this.#requests, frame, signal);
	}

	/** An extension operation's answer, or its stream of outcomes (`operation`). */
	operation(
		frame: Outgoing,
		signal?: AbortSignal,
	): Promise<OperationOutcome<Json | OperationStream<Json>>> {
		return operation(this.#requests, frame, signal);
	}

	async close(): Promise<void> {
		this.#closing = true;
		await this.#connection.close();
	}
}
