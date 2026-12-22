import type { Watch } from "@repo/fold";
import { queryKey } from "@repo/host-model";
import {
	type Client,
	compareRows,
	cursorAfter,
	type SessionChange,
	type SessionCheckout,
	type SessionInfo,
	type SessionOrder,
	type SessionQuery,
} from "@repo/session-model";
import type { CatalogChange, CatalogFold } from "./catalog-folds";
import { DEFAULT_CLIENT_LIMITS } from "./limits";
import { type CatalogEvent, type CatalogState, catalogMachine, MachineCell } from "./machines";
import { asError, isTransient, unlessAborted } from "./retry";

/**
 * Which Sessions a catalog holds. In recent order, `limit` is the initial retained window and
 * page size, expanded only by `loadMore`. In id order it lists the complete query. The default
 * limit is `DEFAULT_CLIENT_LIMITS.catalogRows`. Its checkout names its target: a change is matched
 * by the key the checkout lowers to, which only the host's own name completes.
 */
export type CatalogQuery = Omit<SessionQuery, "cursor" | "checkout"> & {
	readonly checkout?: SessionCheckout;
};

/** What a catalog reads of a client: the paged list and the change feed. */
export type CatalogReads = Pick<Client["sessions"], "list" | "changes">;

/** A fold of the Sessions a query matches, kept current. */
export interface CatalogWatch<V> extends Watch<V> {
	/** The query's feed (`catalogMachine`), `closed` once this watch closed. */
	readonly feed: Watch<CatalogState>;
	/** Expands a recent window by one page; joins a page already in flight. */
	loadMore(): Promise<void>;
	/** Stops this watch; the catalog stops reading once its last watch closed. */
	close(): Promise<void>;
}

const CLOSED: CatalogState = { state: "closed" };

/**
 * The Sessions one query matches, read for every watch of it: a bounded window in recent order,
 * the complete query in id order, adopted after each reset, and each change after it. A change that arrives
 * while the pages are read is held and wins over the listed row, being newer than the page that
 * may have read it; the listing is adopted in the continuation of its last page, so no change
 * falls between the reply and the adoption. A `reset` while pages are read starts a new listing,
 * and a page or error of an older one is dropped when it answers. A catalog reads on one client at a time
 * and resumes after the cursor of the latest change it applied, or lists again when it lost the
 * feed while listing.
 */
export class Catalog {
	readonly #query: CatalogQuery & { readonly limit: number };
	readonly #feed = new MachineCell<CatalogState, CatalogEvent>(catalogMachine, {
		state: "listing",
	});
	/** The adopted rows that match, by id: the authority each watch's fold follows. */
	readonly #rows = new Map<string, SessionInfo>();
	readonly #watchers = new Set<Folding>();
	readonly #stop = new AbortController();
	#capacity: number;
	#more = false;
	#needsRefill = false;
	#cursor: string | undefined;
	#connection: { reads: CatalogReads; signal: AbortSignal; abort(): void } | undefined;
	#pending: Promise<void> = Promise.resolve();
	/** Every read started, joined: `close()` returns once none is left. */
	#reading: Promise<void> = Promise.resolve();
	#attached = false;
	/** Where the feed resumes: the latest change applied, unset while a listing is unadopted. */
	#after: string | undefined;
	#listings = 0;
	/** The listing in progress, and what the feed said since its `reset`. */
	#listing:
		| {
				readonly epoch: number;
				readonly kind: "reset" | "page" | "refill";
				cursor: string;
				readonly held: Map<string, SessionInfo>;
				overtaken?: true;
		  }
		| undefined;
	constructor(query: CatalogQuery, rows = DEFAULT_CLIENT_LIMITS.catalogRows) {
		this.#query = { ...query, limit: query.limit ?? rows };
		this.#capacity = this.#query.limit;
	}

	get state(): Watch<CatalogState> {
		return this.#feed;
	}

	/** A watch of this catalog through `fold`, from the rows adopted so far. */
	watch<S, V>(fold: CatalogFold<S>, view: (state: S) => V): CatalogWatch<V> {
		const watcher = new Watcher(fold, view, this.#sorted(), this.#query.order ?? "id");
		this.#watchers.add(watcher);
		const feed = this.#feed;
		let closing: Promise<void> | undefined;
		return {
			get view() {
				return watcher.view;
			},
			subscribe: (listener) => watcher.subscribe(listener),
			feed: {
				get view() {
					return closing === undefined ? feed.view : CLOSED;
				},
				subscribe: (listener) => feed.subscribe(listener),
			},
			loadMore: () => (closing === undefined ? this.loadMore() : Promise.resolve()),
			close: () => {
				closing ??= this.#leave(watcher);
				return closing;
			},
		};
	}

	/** Expands the adopted recent window, never starting a second page operation. */
	loadMore(): Promise<void> {
		if (this.#listing !== undefined) return this.#pending;
		if (this.#query.order !== "recent" || !this.#more || this.#feed.view.state !== "live")
			return Promise.resolve();
		this.#capacity += this.#query.limit;
		return this.#expand("page");
	}

	/** Starts a read of `reads`: before the first read, or while lost. */
	attach(reads: CatalogReads): boolean {
		const { state } = this.#feed.view;
		if (this.#attached || (state !== "lost" && state !== "listing")) return false;

		// The read is owned before the state is told: a subscriber that closes the catalog from that
		// notification finds the read to stop and join.
		this.#attached = true;
		const previous = this.#reading;
		const reading = this.#read(reads);
		this.#reading = Promise.all([previous, reading]).then(() => undefined);
		if (state === "lost") {
			if (this.#after === undefined) this.#feed.move("relist", { state: "listing" });
			else {
				this.#feed.move("resume", { state: "live", more: this.#more });
				if (
					this.#query.order === "recent" &&
					(this.#needsRefill || this.#rows.size < this.#capacity) &&
					this.#more
				)
					this.#pending = this.#expand("refill");
			}
		}
		return true;
	}

	/** Fails the catalog from outside, as when its link was refused for good. */
	fail(error: Error): void {
		if (this.#feed.move("fail", { state: "failed", error })) this.#stop.abort();
	}

	async close(): Promise<void> {
		this.#stop.abort();
		this.#feed.move("close", { state: "closed" });
		await Promise.all([this.#reading, this.#pending]);
	}

	async #leave(watcher: Folding): Promise<void> {
		this.#watchers.delete(watcher);
		if (this.#watchers.size === 0) await this.close();
	}

	async #read(reads: CatalogReads): Promise<void> {
		const signal = this.#stop.signal;
		let ended: { readonly error: unknown } | undefined;
		try {
			await this.#follow(reads, signal);
		} catch (error) {
			ended = { error };
		}
		this.#attached = false;
		if (signal.aborted) return;

		const error = ended?.error;
		if (ended === undefined || isTransient(error))
			this.#feed.move("lose", {
				state: "lost",
				reason: ended === undefined ? "The change feed ended." : asError(error).message,
			});
		else this.#feed.move("fail", { state: "failed", error: asError(error) });
	}

	/**
	 * Follows the change feed from `#after` until it ends, listing after each `reset`. A listing
	 * that fails ends the read with its error; the feed and every listing end with the read.
	 */
	async #follow(reads: CatalogReads, stopped: AbortSignal): Promise<void> {
		const read = new AbortController();
		const stop = () => read.abort();
		if (stopped.aborted) return;
		stopped.addEventListener("abort", stop, { once: true });
		this.#connection = { reads, signal: read.signal, abort: () => read.abort() };
		let failed: { readonly error: unknown } | undefined;
		let listings: Promise<unknown> = Promise.resolve();
		try {
			const changes = reads.changes({ after: this.#after, signal: read.signal });
			for await (const change of changes) {
				if (!("reset" in change)) {
					this.#changed(change);
					continue;
				}
				const epoch = this.#relist(change.cursor);
				const listing = this.#list(reads, epoch, read.signal).catch((error: unknown) => {
					if (epoch !== this.#listings) return;
					failed ??= { error };
					read.abort();
				});
				listings = Promise.all([listings, listing]);
			}
		} catch (error) {
			// A listing that failed aborted the feed; its error is the one to give.
			if (failed === undefined) throw error;
		} finally {
			read.abort();
			this.#connection = undefined;
			await this.#pending;
			if (this.#listing?.kind !== "reset") this.#listing = undefined;
			stopped.removeEventListener("abort", stop);
			await listings;
		}
		if (failed !== undefined) throw failed.error;
	}

	/** Starts a listing after a `reset` at `cursor`; returns its epoch. */
	#relist(cursor: string): number {
		this.#listings += 1;
		this.#capacity = this.#query.limit;
		this.#listing = { epoch: this.#listings, kind: "reset", cursor, held: new Map() };
		this.#after = undefined;
		this.#feed.move("reset", { state: "listing" });
		return this.#listings;
	}

	/** Reads every page of the listing `epoch`, and adopts it unless a newer one started. */
	async #list(reads: CatalogReads, epoch: number, signal: AbortSignal): Promise<void> {
		if (this.#query.order === "recent") {
			await this.#window(reads, epoch, signal);
			return;
		}
		const listed: SessionInfo[] = [];
		let cursor: string | undefined;
		do {
			const page = await unlessAborted(
				reads.list({ ...this.#query, ...(cursor === undefined ? {} : { cursor }) }),
				signal,
			);
			// In the continuation of the reply: a newer listing makes this one's pages stale.
			if (page === undefined || this.#listing?.epoch !== epoch) return;
			listed.push(...page.value.items);
			cursor = page.value.cursor;
		} while (cursor !== undefined);
		this.#adopt(listed);
	}

	/** Adopts the listing in progress: its rows, each replaced by what the feed said since. */
	#adopt(listed: readonly SessionInfo[]): void {
		const listing = this.#listing;
		if (listing === undefined) return;
		this.#listing = undefined;
		this.#after = listing.cursor;
		this.#rows.clear();
		for (const row of listed) if (!listing.held.has(row.id)) this.#take(row);
		for (const row of listing.held.values()) this.#take(row);
		const sorted = this.#sorted();
		for (const watcher of this.#watchers) watcher.reset(sorted);
		this.#feed.move("listed", { state: "live" });
	}

	#take(row: SessionInfo): void {
		if (matches(this.#query, row)) this.#rows.set(row.id, row);
	}

	/** Applies one change, or holds it for the listing in progress. */
	#changed(change: Extract<SessionChange, { readonly sessions: unknown }>): void {
		const listing = this.#listing;
		if (listing !== undefined) {
			this.#hold(change.sessions);
			listing.cursor = change.cursor;
			if (listing.kind === "reset") return;
		}

		const hadMore = this.#more;
		const step =
			this.#query.order === "recent"
				? this.#changedRecent(change.sessions)
				: this.#changedAll(change.sessions);
		this.#after = change.cursor;
		if (this.#more !== hadMore && this.#feed.view.state === "live")
			this.#feed.move("changed", { state: "live", more: this.#more });
		if (step.put.length > 0 || step.remove.length > 0)
			for (const watcher of this.#watchers) watcher.step(step);
		if (
			this.#query.order === "recent" &&
			(this.#needsRefill || this.#rows.size < this.#capacity) &&
			this.#more &&
			this.#listing === undefined
		)
			this.#pending = this.#expand("refill");
	}

	/** A whole-query catalog touches only named rows; no full identity-map copy per change. */
	#changedAll(rows: readonly SessionInfo[]): CatalogChange {
		const put: SessionInfo[] = [];
		const remove: string[] = [];
		for (const row of rows) {
			const held = this.#rows.get(row.id);
			if (!matches(this.#query, row)) {
				if (held === undefined) continue;
				this.#rows.delete(row.id);
				remove.push(row.id);
			} else if (held === undefined || !sameJson(held, row)) {
				this.#rows.set(row.id, row);
				put.push(row);
			}
		}
		return { put, remove };
	}

	/** Keep a live batch bounded throughout, not after collecting and sorting every changed row. */
	#changedRecent(rows: readonly SessionInfo[]): CatalogChange {
		const before = new Map(this.#rows);
		for (const row of rows) {
			if (!matches(this.#query, row)) {
				// Filling the hole from this batch does not prove the intervening range was read.
				if (this.#rows.delete(row.id) && this.#more) this.#needsRefill = true;
			} else if (!this.#admitted(row)) {
				this.#more = true;
			} else {
				const held = this.#rows.get(row.id);
				if (held === undefined || !sameJson(held, row)) {
					this.#rows.set(row.id, row);
					this.#trim();
				}
			}
		}
		this.#trim();
		return this.#difference(before);
	}

	/** Only rows published before the batch need removals; intermediate admissions stay private. */
	#difference(before: ReadonlyMap<string, SessionInfo>): CatalogChange {
		return {
			put: [...this.#rows.values()].filter((row) => before.get(row.id) !== row),
			remove: [...before.keys()].filter((id) => !this.#rows.has(id)),
		};
	}

	/** A recent race buffer is bounded too; an overtaken reply restarts from a fresh head. */
	#hold(rows: readonly SessionInfo[]): void {
		const listing = this.#listing;
		if (listing === undefined || listing.overtaken) return;
		for (const row of rows) {
			if (!inScope(this.#query, row)) continue;
			if (
				this.#query.order === "recent" &&
				listing.held.size >= this.#capacity &&
				!listing.held.has(row.id)
			) {
				listing.held.clear();
				listing.overtaken = true;
				return;
			}
			listing.held.set(row.id, row);
		}
	}

	/** Starts a page or head reconciliation, owned before notifying subscribers. */
	#expand(kind: "page" | "refill"): Promise<void> {
		const connection = this.#connection;
		if (connection === undefined || connection.signal.aborted) return Promise.resolve();
		this.#listings += 1;
		const epoch = this.#listings;
		this.#listing = { epoch, kind, cursor: this.#after ?? "", held: new Map() };
		this.#pending = this.#window(connection.reads, epoch, connection.signal).catch(
			(error: unknown) => {
				if (connection.signal.aborted || epoch !== this.#listings) return;
				if (isTransient(error)) {
					this.#feed.move("lose", { state: "lost", reason: asError(error).message });
					connection.abort();
				} else this.fail(asError(error));
			},
		);
		this.#feed.move(kind, { state: kind === "page" ? "paging" : "refilling", more: this.#more });
		return this.#pending;
	}

	/** A recent listing reads only to capacity; changes since its start win on every page. */
	async #window(reads: CatalogReads, epoch: number, signal: AbortSignal): Promise<void> {
		const listing = this.#listing;
		if (listing === undefined || listing.epoch !== epoch) return;
		const candidates =
			listing.kind === "page" ? new Map(this.#rows) : new Map<string, SessionInfo>();
		let cursor = listing.kind === "page" ? this.#cursor : undefined;
		let more = false;
		for (;;) {
			const page = await unlessAborted(
				reads.list({ ...this.#query, ...(cursor === undefined ? {} : { cursor }) }),
				signal,
			);
			if (page === undefined || this.#listing !== listing) return;
			if (listing.overtaken) {
				delete listing.overtaken;
				candidates.clear();
				cursor = undefined;
				continue;
			}
			this.#merge(candidates, page.value.items, listing.held);
			const boundary = page.value.cursor;
			cursor = boundary;
			more = boundary !== undefined;
			// Older buffered admissions do not certify the unscanned range above them.
			const covered =
				boundary === undefined
					? candidates.size
					: [...candidates.values()].filter((row) => (row.position ?? "") >= boundary).length;
			if (covered >= this.#capacity || !more) break;
		}

		const before = new Map(this.#rows);
		this.#rows.clear();
		for (const row of candidates.values()) this.#take(row);
		this.#more = more;
		this.#needsRefill = false;
		this.#trim();
		this.#listing = undefined;
		this.#after = listing.cursor;
		if (listing.kind === "reset") {
			const sorted = this.#sorted();
			for (const watcher of this.#watchers) watcher.reset(sorted);
		} else {
			const change = this.#difference(before);
			for (const watcher of this.#watchers) watcher.step(change);
		}
		const event = listing.kind === "reset" ? "listed" : "loaded";
		this.#feed.move(event, { state: "live", more: this.#more });
	}

	/** Feed versions, including filter exits, replace the page's older versions. */
	#merge(
		candidates: Map<string, SessionInfo>,
		listed: readonly SessionInfo[],
		held: ReadonlyMap<string, SessionInfo>,
	): void {
		for (const row of listed)
			if (!held.has(row.id) && matches(this.#query, row)) candidates.set(row.id, row);
		for (const row of held.values()) {
			if (matches(this.#query, row)) candidates.set(row.id, row);
			else candidates.delete(row.id);
		}
	}

	/** An unseen row older than a full window cannot affect it. */
	#admitted(row: SessionInfo): boolean {
		if (row.position === undefined)
			throw new TypeError(`Changed Session ${row.id} has no recent position.`);
		return (
			this.#rows.has(row.id) ||
			this.#rows.size < this.#capacity ||
			this.#cursor === undefined ||
			row.position > this.#cursor
		);
	}

	/** Bounds recents and keeps a continuation that also reaches any evicted row. */
	#trim(): void {
		const sorted = this.#sorted();
		const removed = sorted.slice(this.#capacity);
		for (const row of removed) this.#rows.delete(row.id);
		if (removed.length > 0) this.#more = true;
		const tail = sorted[Math.min(sorted.length, this.#capacity) - 1];
		this.#cursor = tail === undefined ? undefined : cursorAfter(tail, "recent");
	}

	#sorted(): SessionInfo[] {
		return [...this.#rows.values()].sort((a, b) => compareRows(a, b, this.#query.order ?? "id"));
	}
}

/** What a catalog tells each of its watches. */
interface Folding {
	reset(sessions: readonly SessionInfo[]): void;
	step(change: CatalogChange): void;
}

/** One watch's fold and view: told once per listing adopted and once per change it folds. */
class Watcher<S, V> implements Watch<V>, Folding {
	readonly #fold: CatalogFold<S>;
	readonly #view: (state: S) => V;
	readonly #listeners = new Set<() => void>();
	#state: S;
	#shown: { readonly view: V } | undefined;

	constructor(
		fold: CatalogFold<S>,
		view: (state: S) => V,
		sessions: readonly SessionInfo[],
		readonly order: SessionOrder,
	) {
		this.#fold = fold;
		this.#view = view;
		this.#state = fold.initial(sessions, order);
	}

	get view(): V {
		this.#shown ??= { view: this.#view(this.#state) };
		return this.#shown.view;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	reset(sessions: readonly SessionInfo[]): void {
		this.#state = this.#fold.initial(sessions, this.order);
		this.#tell();
	}

	step(change: CatalogChange): void {
		if (this.#fold.step(this.#state, change)) this.#tell();
	}

	#tell(): void {
		this.#shown = undefined;
		for (const listener of [...this.#listeners]) listener();
	}
}

/** Whether `row` is one `query` lists: a change may name any Session the reader may see. */
function matches(query: CatalogQuery, row: SessionInfo): boolean {
	return inScope(query, row) && (query.status === undefined || row.status === query.status);
}

/** A list gives a Session with no parent that is no fork only once it is touched. */
export function listable(row: SessionInfo): boolean {
	return row.parent !== undefined || row.forked === true || row.touched === true;
}

/**
 * Parent, root and keys are immutable: changes outside the query's family, workspace or checkout
 * cannot invalidate a pending page. A workspace or checkout matches the key a host lowers it to.
 * Only a {@link listable} row matches; touched stays, so its first change after its input brings
 * it in.
 */
function inScope(query: CatalogQuery, row: SessionInfo): boolean {
	const key = queryKey(query);
	return (
		listable(row) &&
		(query.parent === undefined || row.parent === query.parent) &&
		(query.root === undefined || row.root === query.root) &&
		(key === undefined || row.keys?.includes(key) === true)
	);
}

/** Whether two rows say the same: the feed may give a Session unchanged. */
function sameJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	const left = a as Readonly<Record<string, unknown>>;
	const right = b as Readonly<Record<string, unknown>>;
	return keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
}
