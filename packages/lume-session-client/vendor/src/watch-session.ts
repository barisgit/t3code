import { type Folder, type Snapshot, type Watch, type Watcher, watch } from "@repo/fold";
import {
	atSessionCursor,
	type Session,
	type SessionEvent,
	type SessionEventType,
	type SessionFold,
	SessionLaggedError,
	UnservedFoldError,
	type WatchItem,
} from "@repo/session-model";
import { RemoteError } from "@repo/wire";
import { type FeedEvent, type FeedState, feedMachine, MachineCell } from "./machines";
import { asError, isTransient, unlessAborted } from "./retry";

export type { SessionFold };

/** What a watch reads of a Session: an in-process handle and a wire handle both have it. */
export type WatchedSession = Pick<Session, "events" | "watch">;

export interface SessionWatchOptions {
	/**
	 * A snapshot of the fold to carry on from: the watch reads only what was recorded after its
	 * `after`. One without `after` names nothing to resume after, so the watch starts from the
	 * fold's initial state and reads from the start.
	 */
	readonly from?: Snapshot;
	/** The event types to read, in place of the fold's. */
	readonly types?: readonly SessionEventType[];
}

/** A fold of one Session kept current: its view, its feed, and where it resumes. */
export interface SessionWatch<V> extends Watch<V> {
	/** The feed's state (`feedMachine`), told apart from the view so a frontend can show either. */
	readonly feed: Watch<FeedState>;
	/**
	 * The Session cursor the watch resumes after: of the latest recorded event read, or the head
	 * at `caught-up` when the types left later events out. Snapshots carry it.
	 */
	readonly after: string | undefined;
	/**
	 * Goes up when a unit the watch does not hold may have changed (`Folder.pageGeneration`), and
	 * the listeners are told: pages read with `Session.page` at another generation may be stale.
	 */
	readonly pageGeneration: number;
	snapshot(): Snapshot;
	/** Stops reading without waiting for an unanswered call; the Session and its runs go on. */
	close(): Promise<void>;
}

/** A watch over a handle its caller owns, which the caller resumes on another handle. */
export interface ResumableWatch<V> extends SessionWatch<V> {
	/**
	 * Goes on with a `lost` watch over another handle of the same Session, after its cursor;
	 * returns whether it took the handle, which it does only while lost. The caller keeps owning
	 * the handle.
	 */
	resume(session: WatchedSession): boolean;
}

/**
 * Folds `session.events({ after, types })` with `fold` and shows the state through `view`, from
 * `options.from` when the fold loads it. A watch of the fold's own types reads `session.watch`
 * instead, so a host that serves the fold answers with its snapshot and only the events after it;
 * a snapshot replaces the state. A watch the host does not serve, whose snapshot exceeds a frame
 * (`too-large`) or does not load, reads `events()` from its own cursor for the rest of its life.
 * Replay reduces incrementally and tells subscribers at catch-up; live events notify as they
 * arrive. On lag the watch catches up again on the same handle after its last applied cursor.
 * A catch-up marker includes current status when requested. The watch folds it at the replay
 * boundary, then folds later statuses in stream order.
 *
 * A stream that breaks (`ConnectError` `unreachable`, or an end the watch did not ask for) leaves
 * the feed `lost`; `resume` goes on over another handle. Any other error fails it.
 */
export function watchSession<S, V>(
	session: WatchedSession,
	fold: SessionFold<S>,
	view: (state: S) => V,
	options: SessionWatchOptions = {},
): ResumableWatch<V> {
	const feed = new SessionFeed(fold, view, options);
	const given = (handle: WatchedSession) => async () => ({
		session: handle,
		release: async () => undefined,
	});
	feed.attach(given(session));
	return Object.assign(feed.watch, {
		resume: (handle: WatchedSession) => feed.attach(given(handle)),
	});
}

/** A handle a feed reads, and what gives it back once the feed stops reading it. */
export interface Opened {
	readonly session: WatchedSession;
	release(): Promise<void>;
}

/** Opens a handle for one read; `signal` aborts when the watch closes. */
export type Opener = (signal: AbortSignal) => Promise<Opened>;

/**
 * One watch's fold and feed. It reads one handle at a time, through one promise it owns, and
 * releases the handle when that read ends. The reconnecting client gives it a handle on each link.
 */
export class SessionFeed<S, V> {
	readonly #watcher: Watcher<S, SessionEvent, V>;
	/** The reader's face of this feed. */
	readonly watch: SessionWatch<V>;
	readonly #feed = new MachineCell<FeedState, FeedEvent>(feedMachine, { state: "replaying" });
	readonly #types: readonly SessionEventType[] | undefined;
	readonly #stop = new AbortController();
	/** Every read started, joined: `close()` returns once none is left. */
	#reading: Promise<void> = Promise.resolve();
	/** Whether a read holds a handle; a feed reads one at a time. */
	#attached = false;
	/** The fold asked of `watch`, while its host may serve it; undefined once it is not. */
	#served: { readonly fold: string; readonly version: number } | undefined;

	constructor(fold: SessionFold<S>, view: (state: S) => V, options: SessionWatchOptions) {
		// A saved state without a cursor would be read again from the start on top of itself.
		const from = options.from?.after === undefined ? undefined : options.from;
		this.#watcher = watch(atSessionCursor(fold), view, from);
		this.#types = options.types ?? fold.types;
		// The host filters by the fold's types, so a watch of other types reads `events()`.
		if (options.types === undefined) this.#served = { fold: fold.name, version: fold.version };
		const watcher = this.#watcher;
		this.watch = {
			get view() {
				return watcher.view;
			},
			subscribe: (listener) => watcher.subscribe(listener),
			feed: this.#feed,
			get after() {
				return watcher.after;
			},
			get pageGeneration() {
				return watcher.pageGeneration;
			},
			snapshot: () => watcher.snapshot(),
			close: () => this.close(),
		};
	}

	get state(): Watch<FeedState> {
		return this.#feed;
	}

	/** Starts a read of the handle `open` gives: before the first read, or while lost. */
	attach(open: Opener): boolean {
		if (this.#attached) return false;
		const { state } = this.#feed.view;
		if (state === "lost") this.#feed.move("resume", { state: "replaying" });
		else if (state !== "replaying") return false;
		this.#attached = true;
		const previous = this.#reading;
		const reading = this.#read(open);
		this.#reading = Promise.all([previous, reading]).then(() => undefined);
		return true;
	}

	/** Fails the feed from outside, as when its link was refused for good. */
	fail(error: Error): void {
		if (this.#feed.move("fail", { state: "failed", error })) this.#stop.abort();
	}

	async close(): Promise<void> {
		this.#stop.abort();
		this.#feed.move("close", { state: "closed" });
		await this.#reading;
	}

	async #read(open: Opener): Promise<void> {
		const signal = this.#stop.signal;
		let opened: Opened | undefined;
		let ended: { readonly error: unknown } | undefined;
		try {
			opened = (await unlessAborted(open(signal), signal, (late) => late.release()))?.value;
			if (opened !== undefined) await this.#follow(opened.session, signal);
		} catch (error) {
			ended = { error };
		}
		// Released before the move, so whoever resumes the feed on `lost` finds it free. A handle
		// whose connection is gone may fail to close; the read is over either way.
		await opened?.release().catch(() => undefined);
		this.#attached = false;
		if (signal.aborted) return;

		const error = ended?.error;
		if (ended === undefined || isTransient(error))
			this.#feed.move("lose", {
				state: "lost",
				reason: ended === undefined ? "The event stream ended." : asError(error).message,
			});
		else this.#feed.move("fail", { state: "failed", error: asError(error) });
	}

	/** Lag ends a read, not the attachment. Continue after exactly what the fold applied. */
	async #follow(session: WatchedSession, signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			try {
				return await this.#followOnce(session, signal);
			} catch (error) {
				if (!(error instanceof SessionLaggedError)) throw error;
				this.#feed.move("lag", { state: "replaying" });
			}
		}
	}

	/** Reads until the stream ends: an incremental replay, then each live event. */
	async #followOnce(session: WatchedSession, signal: AbortSignal): Promise<void> {
		if (this.#served !== undefined && (await this.#followServed(session, this.#served, signal)))
			return;
		const { after } = this.#watcher;
		const types = this.#types;
		await this.#fold(
			signal,
			mapped(
				session.events({
					...(after === undefined ? {} : { after }),
					...(types === undefined ? {} : { types }),
					signal,
				}),
				(event): WatchItem => ({ event }),
			),
		);
	}

	/**
	 * Reads the host's watch of the fold; false, with nothing folded, when the host does not serve
	 * it or its snapshot is too large or does not load, for the caller to read `events()` instead.
	 */
	async #followServed(
		session: WatchedSession,
		served: { readonly fold: string; readonly version: number },
		signal: AbortSignal,
	): Promise<boolean> {
		const { after } = this.#watcher;
		let read = false;
		try {
			await this.#fold(
				signal,
				mapped(
					session.watch({ ...served, ...(after === undefined ? {} : { after }), signal }),
					(item) => {
						read = true;
						return item;
					},
				),
			);
			return true;
		} catch (error) {
			// An unloaded snapshot folded nothing, so the cursor is still `after`.
			if (!(error instanceof UnloadedSnapshot) && (read || !refusedServing(error))) throw error;
		}
		this.#served = undefined;
		return false;
	}

	/**
	 * Folds a snapshot and the recorded prefix without retaining the input events. The folder has
	 * applied (and advanced past) every item it took if the stream breaks before catch-up.
	 */
	async #fold(signal: AbortSignal, items: AsyncIterable<WatchItem>): Promise<void> {
		const iterator = items[Symbol.asyncIterator]();
		try {
			const live = await this.#watcher.batch((fold) => readReplay(iterator, signal, fold));
			if (!live || signal.aborted) return;
			this.#feed.move("caught-up", { state: "live" });
			await readLive(iterator, signal, (event) => this.#watcher.read(event));
		} finally {
			await iterator.return?.();
		}
	}
}

async function readReplay<S>(
	iterator: AsyncIterator<WatchItem>,
	signal: AbortSignal,
	{ read, load }: Pick<Folder<S, SessionEvent>, "read" | "load">,
): Promise<boolean> {
	while (!signal.aborted) {
		const next = await iterator.next();
		if (next.done || signal.aborted) return false;
		const { value } = next;
		if ("snapshot" in value) {
			if (!load(value.snapshot)) throw new UnloadedSnapshot();
			continue;
		}
		read(value.event);
		if (value.event.type !== "caught-up" || value.event.lagged === true) continue;
		const { current } = value.event;
		if (current !== undefined) {
			const { status, waitingFor } = current;
			read({ type: "status", seq: value.event.seq, status, ...(waitingFor && { waitingFor }) });
		}
		return true;
	}
	return false;
}

async function readLive(
	iterator: AsyncIterator<WatchItem>,
	signal: AbortSignal,
	accept: (event: SessionEvent) => void,
): Promise<void> {
	while (!signal.aborted) {
		const next = await iterator.next();
		if (next.done || signal.aborted) return;
		if ("event" in next.value) accept(next.value.event);
	}
}

/** A served snapshot the fold did not load: the read goes on with `events()`. */
class UnloadedSnapshot extends Error {
	constructor() {
		super("The served snapshot does not load.");
		this.name = "UnloadedSnapshot";
	}
}

/** Whether a watch failed before any item because its fold is not served whole. */
function refusedServing(error: unknown): boolean {
	return (
		error instanceof UnservedFoldError ||
		error instanceof UnloadedSnapshot ||
		(error instanceof RemoteError && error.code === "too-large")
	);
}

async function* mapped<T, U>(items: AsyncIterable<T>, map: (item: T) => U): AsyncGenerator<U> {
	for await (const item of items) yield map(item);
}
