import { type Snapshot, type Watch, type Watcher, watch } from "@repo/fold";
import {
	atSessionCursor,
	type Session,
	type SessionEvent,
	type SessionEventType,
	type SessionFold,
	UnservedFoldError,
	type WatchItem,
} from "@repo/session-model";
import { RemoteError } from "@repo/wire";
import { type FeedEvent, type FeedState, feedMachine, MachineCell } from "./machines";
import { asError, isTransient, unlessAborted } from "./retry";

export type { SessionFold };

/** What a watch reads of a Session: an in-process handle and a wire handle both have it. */
export type WatchedSession = Pick<Session, "events" | "info" | "watch">;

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
 * (`too-large`) or does not load, reads `events()` from its own cursor for the rest of its life. What was recorded since the cursor is folded as one batch
 * at `caught-up`, so subscribers hear of a replay once however long it is; live events are folded
 * as they arrive. Session status is live only, so at each `caught-up` the watch reads `info()` and
 * folds its status as a `status` event, unless the types leave status out: after a gap the view
 * shows the status the Session has, not the last one this reader saw.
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

	/** Reads the stream until it ends: the replay as one batch, then each live event. */
	async #follow(session: WatchedSession, signal: AbortSignal): Promise<void> {
		if (this.#served !== undefined && (await this.#followServed(session, this.#served, signal)))
			return;
		const { after } = this.#watcher;
		const types = this.#types;
		await this.#fold(
			session,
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
		const items = session.watch({ ...served, ...(after === undefined ? {} : { after }), signal });
		let read = false;
		try {
			await this.#fold(
				session,
				signal,
				mapped(items, (item) => {
					read = true;
					return item;
				}),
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
	 * Folds `items`: a snapshot held until the replay after it has caught up, the replay as one
	 * batch with the status `info()` gives then, then each live event. What arrived before a break
	 * is folded, so the resume reads after it, not again. A snapshot the fold does not load is
	 * folded with nothing after it, and ends serving (`#served`).
	 */
	async #fold(
		session: WatchedSession,
		signal: AbortSignal,
		items: AsyncIterable<WatchItem>,
	): Promise<void> {
		let snapshot: Snapshot | undefined;
		const replay: SessionEvent[] = [];
		let live = false;
		// Folds what is held; false, folding nothing, when the snapshot does not load.
		const take = (): boolean => {
			const from = snapshot;
			snapshot = undefined;
			const events = replay.splice(0);
			if (from === undefined) this.#watcher.readAll(events);
			return from === undefined || this.#watcher.load(from, events);
		};
		try {
			for await (const item of items) {
				if ("snapshot" in item) {
					snapshot = item.snapshot;
					continue;
				}
				if (live) {
					this.#watcher.read(item.event);
					continue;
				}
				replay.push(item.event);
				if (item.event.type !== "caught-up") continue;
				const status = await this.#status(session, signal);
				if (status === undefined) return;
				replay.push(...status);
				if (!take()) throw new UnloadedSnapshot();
				live = true;
				this.#feed.move("caught-up", { state: "live" });
			}
		} finally {
			const held = snapshot !== undefined || replay.length > 0;
			if (held && !signal.aborted && !take()) this.#served = undefined;
		}
	}

	/**
	 * The status `info()` gives now, as the event to fold after the replay: read once the stream
	 * caught up, so every later change arrives on the stream after it. `[]` when the types leave
	 * status out; `undefined` once the watch closed.
	 */
	async #status(
		session: WatchedSession,
		signal: AbortSignal,
	): Promise<readonly SessionEvent[] | undefined> {
		if (this.#types !== undefined && !this.#types.includes("status")) return [];
		const answered = await unlessAborted(session.info(), signal);
		if (answered === undefined) return undefined;
		const { status, lastSeq, waitingFor } = answered.value;
		return [{ type: "status", seq: lastSeq, status, ...(waitingFor && { waitingFor }) }];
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
