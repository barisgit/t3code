import type { Watch } from "@repo/fold";
import { queryKey } from "@repo/host-model";
import type { Client } from "@repo/session-model";
import { Catalog, type CatalogQuery, type CatalogWatch } from "./catalog";
import type { CatalogFold } from "./catalog-folds";
import type { SessionObservation } from "./connect";
import { type ClientLimits, clientLimits } from "./limits";
import { type LinkEvent, type LinkState, linkMachine, MachineCell } from "./machines";
import { asError, type Clock, isTransient, retryDelay, systemClock, unlessAborted } from "./retry";
import {
	type Opener,
	SessionFeed,
	type SessionFold,
	type SessionWatch,
	type SessionWatchOptions,
} from "./watch-session";

type Observing = { readonly sessions: { observe(id: string): Promise<SessionObservation> } };

export interface ClientOptions<C extends Client = Client> {
	/**
	 * Opens a connected `Client`: `connect(dial(url), { token, signal })` over the wire, or an
	 * in-process host's client. The second argument carries this client's resolved read limits.
	 * A `ConnectError` `unreachable` is tried again; any other rejection
	 * fails the link. `signal` aborts when the client closes.
	 */
	readonly connect: (signal: AbortSignal, limits: ClientLimits) => Promise<C>;
	/** Read resources shared by each connector attempt, catalog and composed page store. */
	readonly limits?: Partial<ClientLimits>;
	/** Waits out the delay between attempts; real timers by default. */
	readonly clock?: Clock;
}

/** A client that keeps its link and resumes what it watches after a reconnect. */
export interface ReconnectingClient<C extends Client = Client> {
	/** The link's state (`linkMachine`): a failed attempt's count and message included. */
	readonly link: Watch<LinkState>;
	/**
	 * Borrows the current native Client, waiting for a link or rejecting on refusal or owner close.
	 * The owner closes the link. Commands and handles do not follow it across reconnects.
	 */
	client(): Promise<C>;
	/**
	 * One Session as a scope of this client: the same scope for the same id while it has a watch
	 * open, so what the Session needs once, whatever reads it, belongs to the scope.
	 */
	session(id: string): SessionScope;
	/**
	 * The Sessions `query` matches as a scope of this client: the same scope while it has a watch.
	 * A checkout without a string target is a `TypeError`: a change is matched by the key the
	 * checkout lowers to, which needs the target.
	 */
	sessions(query?: CatalogQuery): SessionsScope;
	/**
	 * Closes every watch and catalog and the link, ending any wait for a retry at once; returns once
	 * every one, also one closed before, has given its handle back or ended its reads.
	 */
	close(): Promise<void>;
}

export interface SessionScope {
	readonly id: string;
	/**
	 * A fold of this Session's events, kept current across reconnects: after each it resumes from
	 * its own cursor, so it folds every recorded event once. It fails on its own when the Session
	 * refuses it (`RemoteError` `deleted`, `unauthorized`, `not-found`), and with the link when the
	 * link is refused.
	 */
	watch<S, V>(
		fold: SessionFold<S>,
		view: (state: S) => V,
		options?: SessionWatchOptions,
	): SessionWatch<V>;
}

export interface SessionsScope {
	readonly query: CatalogQuery;
	/**
	 * A fold of the Sessions the query matches, kept current across reconnects: every watch of the
	 * scope shares one listing and one change feed. It fails when the server refuses the query or
	 * the link, and the scope stops reading once its last watch closed.
	 */
	watch<S, V>(fold: CatalogFold<S>, view: (state: S) => V): CatalogWatch<V>;
}

/**
 * A client that connects through `options.connect` and keeps connecting: a lost link connects
 * again at once, then after each transient failure waits 0.5 s, doubling up to 30 s; a permanent
 * refusal fails the link and every watch. One loop owns every attempt and every wait.
 */
export function createClient<C extends Client = Client>(
	options: ClientOptions<C>,
): ReconnectingClient<C> {
	return new Reconnecting(options);
}

/**
 * A Session with watches open: it enters the client at its first watch and leaves at its last
 * close, the points where a Session-wide hold of the reader attaches.
 */
interface Scoped {
	readonly scope: SessionScope;
	readonly feeds: Set<Reader>;
}

/** A query with watches open, read by one catalog until its last watch closes. */
interface Cataloged {
	readonly scope: SessionsScope;
	readonly catalog: Catalog;
}

/** What the client reads on each link: a Session watch's feed or a catalog. */
interface Reader {
	readonly state: Watch<{ readonly state: string }>;
	fail(error: Error): void;
	close(): Promise<void>;
}

/** A reader the client keeps: how it reads on a link, and the link generation it last read on. */
interface Kept {
	/** Starts a read on `client` unless one is on; returns whether it started. */
	readonly attach: (client: Client) => boolean;
	/** Takes the reader out of its scope, once it closed or failed. */
	readonly leave: () => void;
	generation: number;
}

/** The link this client is on, numbered so a watch's loss is told apart from an older link's. */
interface Current<C extends Client> {
	readonly client: C;
	readonly generation: number;
	/** Resolves when a watch reading on this link lost its stream. */
	readonly lost: PromiseWithResolvers<void>;
}

class Reconnecting<C extends Client> implements ReconnectingClient<C> {
	readonly #connect: ClientOptions<C>["connect"];
	readonly #limits: ClientLimits;
	readonly #clock: Clock;
	readonly #link = new MachineCell<LinkState, LinkEvent>(linkMachine, { state: "connecting" });
	readonly #stop = new AbortController();
	readonly #watches = new Map<Reader, Kept>();
	/** The Sessions with watches open, by id. */
	readonly #scopes = new Map<string, Scoped>();
	/** The queries with watches open, by `catalogKey`. */
	readonly #catalogs = new Map<string, Cataloged>();
	/** The closing of every reader that left, joined: `close()` returns once it settled. */
	#leaving: Promise<void> = Promise.resolve();
	readonly #running: Promise<void>;
	#current: Current<C> | undefined;
	#generation = 0;

	constructor(options: ClientOptions<C>) {
		this.#limits = clientLimits(options.limits);
		this.#connect = options.connect;
		this.#clock = options.clock ?? systemClock;
		this.#running = this.#run();
	}

	get link(): Watch<LinkState> {
		return this.#link;
	}

	async client(): Promise<C> {
		const stopped = this.#stop.signal;
		const result = Promise.withResolvers<C>();
		const check = () => {
			const link = this.#link.view;
			if (stopped.aborted) result.reject(new Error("The client is closed."));
			else if (link.state === "failed") result.reject(link.error);
			else if (this.#current !== undefined) result.resolve(this.#current.client);
		};
		const off = this.#link.subscribe(check);
		stopped.addEventListener("abort", check, { once: true });
		try {
			check();
			return await result.promise;
		} finally {
			off();
			stopped.removeEventListener("abort", check);
		}
	}

	session(id: string): SessionScope {
		const scoped = this.#scopes.get(id);
		if (scoped !== undefined) return scoped.scope;
		const scope: SessionScope = {
			id,
			watch: (fold, view, options = {}) => {
				const feed = new SessionFeed(fold, view, options);
				if (this.#refused(feed)) return feed.watch;
				// A scope given out before its Session's last close joins the one now open, if any.
				let scoped = this.#scopes.get(id);
				if (scoped === undefined) {
					scoped = { scope, feeds: new Set() };
					this.#scopes.set(id, scoped);
				}
				const { feeds } = scoped;
				feeds.add(feed);
				this.#keep(feed, {
					attach: (client) => feed.attach(opener(client, id)),
					leave: () => {
						feeds.delete(feed);
						if (feeds.size === 0) this.#scopes.delete(id);
					},
					generation: 0,
				});
				return feed.watch;
			},
		};
		return scope;
	}

	sessions(query: CatalogQuery = {}): SessionsScope {
		// The type requires the target; a caller without types could still leave it out and get a
		// catalog that silently matches no change.
		if (query.checkout !== undefined && typeof query.checkout.target !== "string")
			throw new TypeError("A catalog's checkout names its target, the host's full id of it.");
		const key = catalogKey(query);
		const cataloged = this.#catalogs.get(key);
		if (cataloged !== undefined) return cataloged.scope;
		const scope: SessionsScope = {
			query,
			watch: (fold, view) => {
				// A scope given out before its query's last close joins the catalog now open, if any.
				const open = this.#catalogs.get(key);
				if (open !== undefined) return open.catalog.watch(fold, view);
				const catalog = new Catalog(query, this.#limits.catalogRows);
				const watch = catalog.watch(fold, view);
				if (this.#refused(catalog)) return watch;
				this.#catalogs.set(key, { scope, catalog });
				this.#keep(catalog, {
					attach: (client) => catalog.attach(client.sessions),
					leave: () => this.#catalogs.delete(key),
					generation: 0,
				});
				return watch;
			},
		};
		return scope;
	}

	async close(): Promise<void> {
		this.#stop.abort();
		// Every watch gives its handle back before the link's client closes: a closed client
		// refuses the handles' calls.
		await Promise.all([...this.#watches.keys()].map((feed) => feed.close()));
		await this.#leaving;
		this.#current?.lost.resolve();
		await this.#running;
		this.#link.move("close", { state: "closed" });
	}

	/** Fails `reader` when the link was refused or the client closed; returns whether it did. */
	#refused(reader: Reader): boolean {
		const link = this.#link.view;
		if (link.state !== "failed" && !this.#stop.signal.aborted) return false;
		reader.fail(link.state === "failed" ? link.error : new Error("The client is closed."));
		return true;
	}

	/** Keeps `reader` until it closes or fails, reading on every link. */
	#keep(reader: Reader, kept: Kept): void {
		this.#watches.set(reader, kept);
		reader.state.subscribe(() => this.#feedMoved(reader));
		this.#attach(reader);
	}

	/** A closed or failed reader leaves its scope, and the scope the client at its last close. */
	#leave(feed: Reader): void {
		const kept = this.#watches.get(feed);
		if (kept === undefined) return;
		this.#watches.delete(feed);
		kept.leave();
		// Its read may still be giving its handle back; the client owns that until it settles.
		this.#leaving = Promise.all([this.#leaving, feed.close()]).then(() => undefined);
	}

	/** A reader moved: a closed or failed one leaves, a lost one resumes or takes the link down. */
	#feedMoved(feed: Reader): void {
		const { state } = feed.state.view;
		if (state === "closed" || state === "failed") {
			this.#leave(feed);
			return;
		}
		if (state !== "lost") return;
		const current = this.#current;
		const kept = this.#watches.get(feed);
		if (current === undefined || kept === undefined) return;
		// A stream that broke on this link says the link is gone; one from an older link resumes now.
		if (kept.generation === current.generation) {
			this.#current = undefined;
			current.lost.resolve();
		} else this.#attach(feed);
	}

	/** Starts `feed` reading on the current link, if there is one and it is not reading. */
	#attach(feed: Reader): void {
		const current = this.#current;
		const kept = this.#watches.get(feed);
		if (current === undefined || kept === undefined) return;
		if (kept.attach(current.client)) kept.generation = current.generation;
	}

	/** The one loop: connect, serve watches until the link is lost, wait out failures, again. */
	async #run(): Promise<void> {
		const signal = this.#stop.signal;
		let failures = 0;
		while (!signal.aborted) {
			let connected: { readonly value: C } | undefined;
			try {
				connected = await unlessAborted(this.#connect(signal, this.#limits), signal, (late) =>
					late.close(),
				);
			} catch (error) {
				if (signal.aborted) return;
				failures += 1;
				const failure = { attempts: failures, message: asError(error).message };
				if (!isTransient(error)) return this.#fail(failure, asError(error));
				const delayMs = retryDelay(failures);
				this.#link.move("wait", { state: "waiting", failure, delayMs });
				// A clock that fails ends its wait early; the attempts still count toward the next delay.
				await this.#clock.sleep(delayMs, signal).catch(() => undefined);
				this.#link.move("retry", { state: "connecting", failure });
				continue;
			}
			if (connected === undefined) return;
			failures = 0;
			await this.#serve(connected.value);
			if (!signal.aborted) this.#link.move("lose", { state: "connecting" });
		}
	}

	/** Puts every watch on `client` and holds the link until one loses its stream or its connection ends. */
	async #serve(client: C): Promise<void> {
		this.#generation += 1;
		const current: Current<C> = {
			client,
			generation: this.#generation,
			lost: Promise.withResolvers<void>(),
		};
		this.#current = current;
		this.#link.move("open", { state: "open" });
		for (const feed of [...this.#watches.keys()]) this.#attach(feed);
		// A connection that ended takes the link down with no watch to notice it.
		const { ended } = client as { readonly ended?: Promise<unknown> };
		await Promise.race(
			ended === undefined ? [current.lost.promise] : [current.lost.promise, ended],
		);
		this.#current = undefined;
		// The streams on it end as lost and resume on the next link; a lost client may fail to close.
		await client.close().catch(() => undefined);
	}

	#fail(failure: { attempts: number; message: string }, error: Error): void {
		this.#link.move("fail", { state: "failed", failure, error });
		for (const feed of [...this.#watches.keys()]) feed.fail(error);
	}
}

/** Opens the Session `id` on `client` for one read, and closes it after. */
function opener(client: Client, id: string): Opener {
	return async (signal) => {
		const observing = observeWith(client);
		const found = await unlessAborted(observing.sessions.observe(id), signal, (late) =>
			late.close(),
		);
		if (found === undefined) throw signal.reason;
		const session = found.value;
		// Async, so a handle that refuses at once (its client closed) rejects and is let go.
		return { session, release: async () => session.close() };
	};
}

/**
 * One key per query: its fields in a fixed order, those left out absent, and its workspace or
 * checkout as the key it lowers to, so two queries share a catalog only when they list alike.
 */
function catalogKey(query: CatalogQuery): string {
	const { parent, root, status, limit, order } = query;
	return JSON.stringify([
		parent ?? null,
		root ?? null,
		queryKey(query) ?? null,
		status ?? null,
		limit ?? null,
		order ?? "id",
	]);
}

function observeWith(client: Client): Client & Observing {
	if (!("observe" in client.sessions) || typeof client.sessions.observe !== "function")
		throw new Error("This client does not provide non-attending Session observation.");
	return client as Client & Observing;
}
