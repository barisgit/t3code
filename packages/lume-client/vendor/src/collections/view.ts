import type {
	CollectionCancelResult,
	CollectionId,
	CollectionQuery,
	CollectionRow,
	CollectionWindow,
	CollectionWindowAt,
	ItemId,
	ItemSummary,
} from "@repo/protocol";
import type { CollectionPort, CollectionView } from "./contracts";
import { rowId, WindowSet } from "./windows";

/** Rows kept loaded beyond each edge of the viewport, so scrolling finds them there. */
const PREFETCH_ROWS = 200;

/** The wait before a lost subscription is opened again, doubling up to the cap. */
const RETRY_FIRST_MS = 250;
const RETRY_MAX_MS = 5_000;

/** A refresh restarts when the result moves under it, pausing after each run of this many tries. */
const ATTEMPTS_PER_PAUSE = 5;

/**
 * One subscription's life. Revisions count per subscription, so what the view knows of them lives
 * here: a reopened subscription starts again from its own, and replies of an older epoch are
 * ignored.
 */
interface Epoch {
	readonly subscriptionId: string;
	/** The newest revision any reply of this subscription has named. */
	known: number;
}

/**
 * A {@link CollectionView} over the `collection.*` operations. The view holds the windows of one
 * revision. When the host's revision moves, it fetches the windows the client needs (around its
 * anchor and viewport) and swaps them in together. Catch-up can add rows in later revisions.
 * A subscription the host lost (a restart, a replaced attachment) is opened again with the
 * current query and anchor, and the client sees one change.
 */
export class CollectionViewImpl implements CollectionView {
	readonly collection: CollectionId;
	readonly #port: CollectionPort;
	readonly #listeners = new Set<() => void>();
	readonly #stop = new AbortController();
	/** Settles with the current epoch; replaced by a pending one while the subscription is lost. */
	#ready = Promise.withResolvers<Epoch>();
	#query: CollectionQuery;
	/** Counts `setQuery` calls: a reply asked under an older count answers a replaced query. */
	#queryVersion = 0;
	#epoch: Epoch | undefined;
	#windows: WindowSet | undefined;
	#generation = 0;
	#viewport = { start: 0, end: 0 };
	#anchor: ItemId | undefined;
	#queryDirty = false;
	#stale = false;
	#pumping = false;
	#pumpAgain = false;
	#notifying = false;
	#closed = false;
	#error: unknown;

	constructor(port: CollectionPort, collection: CollectionId, query: CollectionQuery) {
		this.#port = port;
		this.collection = collection;
		this.#query = query;
		// A view nobody asks a summary of never observes this promise.
		this.#ready.promise.catch(() => undefined);
		this.#run().catch((error: unknown) => {
			this.#error = error;
			this.#notify();
		});
	}

	get query(): CollectionQuery {
		return this.#query;
	}

	get error(): unknown {
		return this.#error;
	}

	get ready(): boolean {
		return this.#windows !== undefined;
	}

	get generation(): number {
		return this.#generation;
	}

	get building(): CollectionWindow["building"] {
		return this.#windows?.building;
	}

	get total(): number {
		return this.#windows?.total ?? 0;
	}

	get partial(): boolean {
		return this.#windows?.partial ?? false;
	}

	row(index: number): CollectionRow | undefined {
		return this.#windows?.row(index);
	}

	indexOf(id: ItemId): number | undefined {
		return this.#windows?.indexOf(id);
	}

	setQuery(query: CollectionQuery): void {
		this.#query = query;
		this.#queryVersion += 1;
		this.#queryDirty = true;
		this.#pump();
	}

	viewport(start: number, end: number): void {
		this.#viewport = { start, end };
		this.#windows?.keepNear(start - 3 * PREFETCH_ROWS, end + 3 * PREFETCH_ROWS, this.#anchor);
		this.#pump();
	}

	anchor(id: ItemId | undefined): void {
		this.#anchor = id;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async summary(id: ItemId | undefined): Promise<ItemSummary> {
		const { subscriptionId } = await this.#ready.promise;
		return this.#port.request("collection.summary", {
			subscriptionId,
			...(id === undefined ? {} : { item: id }),
		});
	}

	async cancel(id: ItemId): Promise<CollectionCancelResult> {
		const { subscriptionId } = await this.#ready.promise;
		return this.#port.request("collection.cancel", { subscriptionId, item: id });
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#stop.abort();
		this.#ready.reject(new Error("collection view closed"));
		this.#listeners.clear();
		const epoch = this.#epoch;
		this.#epoch = undefined;
		if (epoch !== undefined) this.#release(epoch);
	}

	/** The host also ends a subscription with its attachment, so a failed close leaves nothing. */
	#release(epoch: Epoch): void {
		this.#port
			.request("collection.close", { subscriptionId: epoch.subscriptionId })
			.catch(() => undefined);
	}

	/** Opens the subscription, follows its revisions, and opens it again when it is lost. */
	async #run(): Promise<void> {
		let wait = RETRY_FIRST_MS;
		while (!this.#closed) {
			// The client keeps the rows it has while the subscription is reopened.
			const epoch = await this.#open().catch((error: unknown) => {
				this.#error = error;
				this.#notify();
			});
			if (epoch !== undefined) {
				wait = RETRY_FIRST_MS;
				await this.#follow(epoch).catch((error: unknown) => this.#lose(epoch, error));
			}
			if (this.#closed) return;
			await this.#port.sleep(wait, this.#stop.signal);
			wait = Math.min(wait * 2, RETRY_MAX_MS);
		}
	}

	async #open(): Promise<Epoch> {
		const version = this.#queryVersion;
		const opened = await this.#port.request("collection.open", {
			collection: this.collection,
			query: this.#query,
			at: this.#at(),
		});
		const epoch: Epoch = { subscriptionId: opened.subscriptionId, known: opened.window.revision };
		if (this.#closed) {
			this.#release(epoch);
			throw new Error("collection view closed");
		}
		this.#epoch = epoch;
		// A query set while the open was in flight is sent next; this window is for the old one.
		this.#queryDirty = this.#queryVersion !== version;
		this.#stale = false;
		// Install notifies in a microtask: clear the old failure before observers see recovery.
		this.#error = undefined;
		this.#install(epoch, version, new WindowSet(opened.window));
		this.#ready.resolve(epoch);
		this.#pump();
		return epoch;
	}

	/**
	 * Ends the epoch the view lost, once: later callers wait for the next one, and the host is told
	 * in case it still holds the subscription.
	 */
	#lose(epoch: Epoch, error: unknown): void {
		if (this.#epoch !== epoch) return;
		this.#epoch = undefined;
		this.#error = error;
		this.#notify();
		this.#ready = Promise.withResolvers<Epoch>();
		this.#ready.promise.catch(() => undefined);
		this.#release(epoch);
	}

	/** Long-polls the revision; each move marks the held windows stale. Ends on loss. */
	async #follow(epoch: Epoch): Promise<void> {
		while (!this.#closed && this.#epoch === epoch) {
			const { subscriptionId } = epoch;
			const changed = await this.#port.request("collection.changes", {
				subscriptionId,
				revision: epoch.known,
			});
			if (changed.closed === true) throw new Error("collection subscription closed by the host");
			if (changed.revision > epoch.known) {
				epoch.known = changed.revision;
				this.#stale = true;
				this.#pump();
			}
		}
	}

	/** Runs the fetches the view owes, one at a time; a call during a run asks for another pass. */
	#pump(): void {
		if (this.#pumpAgain || this.#epoch === undefined) return;
		if (this.#pumping) {
			this.#pumpAgain = true;
			return;
		}
		this.#pumping = true;
		this.#drain().catch((error: unknown) => {
			this.#error = error;
			this.#notify();
		});
	}

	async #drain(): Promise<void> {
		try {
			do {
				this.#pumpAgain = false;
				while (!this.#closed && (await this.#step())) {
					// One fetch per step; stops when nothing is owed.
				}
			} while (this.#pumpAgain && !this.#closed);
		} finally {
			// Cleared in the same turn as the last check: a pump in any later microtask starts a new run
			// instead of setting `#pumpAgain` for a run that already ended.
			this.#pumping = false;
		}
	}

	/**
	 * One owed fetch; false when nothing is owed. A failed fetch loses the epoch, and the run loop
	 * opens the subscription again.
	 */
	async #step(): Promise<boolean> {
		const epoch = this.#epoch;
		if (epoch === undefined) return false;
		try {
			return await this.#fetchOwed(epoch);
		} catch (error) {
			this.#lose(epoch, error);
			return false;
		}
	}

	async #fetchOwed(epoch: Epoch): Promise<boolean> {
		const { subscriptionId } = epoch;
		const version = this.#queryVersion;

		if (this.#queryDirty) {
			this.#queryDirty = false;
			const window = await this.#port.request("collection.setQuery", {
				subscriptionId,
				query: this.#query,
				at: this.#at(),
			});
			if (this.#epoch !== epoch) return false;
			// A newer query is sent next; this answer is for the one it replaced.
			if (this.#queryVersion !== version) return true;
			if (!this.#install(epoch, version, new WindowSet(window))) this.#stale = true;
			return true;
		}
		if (this.#stale) {
			this.#stale = false;
			await this.#refresh(epoch);
			return true;
		}

		const windows = this.#windows;
		if (windows === undefined) return false;
		const missing = windows.firstMissing(
			this.#viewport.start - PREFETCH_ROWS,
			this.#viewport.end + PREFETCH_ROWS,
		);
		if (missing === undefined) return false;

		const window = await this.#port.request("collection.window", {
			subscriptionId,
			at: this.#continuing(windows, missing),
		});
		if (this.#epoch !== epoch) return false;
		if (this.#queryVersion !== version || !this.#accepts(epoch, window.revision)) return true;
		if (window.revision !== windows.revision) {
			// The result moved under the fetch: its window belongs to a revision not held yet.
			this.#stale = true;
			return true;
		}
		windows.add(window);
		this.#notify();
		return true;
	}

	/**
	 * Fetches the windows the client needs at the host's newest revision (around its anchor, and
	 * covering its viewport) and swaps them in as one. Until a complete set is ready the view keeps
	 * the one it has.
	 */
	async #refresh(epoch: Epoch): Promise<void> {
		const version = this.#queryVersion;
		const viewport = this.#viewport;
		const anchor = this.#anchor;
		const anchorWas = anchor === undefined ? undefined : this.#windows?.indexOf(anchor);

		for (let attempt = 1; ; attempt += 1) {
			const collected = await this.#collect(epoch, viewport, anchor, anchorWas);
			// A replaced query or epoch is refetched by its own path.
			if (this.#epoch !== epoch || this.#queryVersion !== version) return;
			if (collected !== undefined) {
				// A newer revision announced while the set was being delivered refreshes again.
				if (!this.#install(epoch, version, collected.set)) {
					this.#stale = true;
					return;
				}
				// The viewport follows the anchor, so the rows on screen stay the same rows.
				if (this.#viewport === viewport && this.#anchor === anchor)
					this.#viewport = collected.cover;
				return;
			}
			if (attempt % ATTEMPTS_PER_PAUSE === 0)
				await this.#port.sleep(RETRY_FIRST_MS, this.#stop.signal);
		}
	}

	/**
	 * One try at a complete set: the window around the anchor plus whatever covers the viewport
	 * moved with the anchor. Undefined when a reply was stale or the result moved under it.
	 */
	async #collect(
		epoch: Epoch,
		viewport: { start: number; end: number },
		anchor: ItemId | undefined,
		anchorWas: number | undefined,
	): Promise<{ set: WindowSet; cover: { start: number; end: number } } | undefined> {
		const { subscriptionId } = epoch;
		const first = await this.#port.request("collection.window", {
			subscriptionId,
			at: this.#at(),
		});
		if (!this.#accepts(epoch, first.revision)) return undefined;
		const set = new WindowSet(first);
		const anchorNow = anchor === undefined ? undefined : set.indexOf(anchor);
		const shift = anchorNow === undefined || anchorWas === undefined ? 0 : anchorNow - anchorWas;
		const cover = { start: Math.max(0, viewport.start + shift), end: viewport.end + shift };
		for (
			let missing = set.firstMissing(cover.start, cover.end);
			missing !== undefined;
			missing = set.firstMissing(cover.start, cover.end)
		) {
			const next = await this.#port.request("collection.window", {
				subscriptionId,
				at: this.#continuing(set, missing),
			});
			if (this.#epoch !== epoch || next.revision !== set.revision) return undefined;
			if (!this.#accepts(epoch, next.revision)) return undefined;
			set.add(next);
		}
		return { set, cover };
	}

	/** Takes a reply's revision as known unless it is older than one already seen. */
	#accepts(epoch: Epoch, revision: number): boolean {
		if (revision < epoch.known) return false;
		epoch.known = revision;
		return true;
	}

	/** The request that loads index `missing`: after the row before it when held, else by index. */
	#continuing(windows: WindowSet, missing: number): CollectionWindowAt {
		const before = windows.row(missing - 1);
		return before === undefined
			? { kind: "index", index: missing }
			: { kind: "after", id: rowId(before) };
	}

	/** Where a window should start: around the anchor, else at the viewport. */
	#at(): CollectionWindowAt {
		if (this.#anchor !== undefined) return { kind: "around", id: this.#anchor };
		return this.#viewport.start > 0
			? { kind: "index", index: this.#viewport.start }
			: { kind: "start" };
	}

	/**
	 * The one place rows become what the view shows. A set is shown only while its epoch is the
	 * current one, its query is the one set last and no newer revision is known; otherwise it is
	 * dropped and the caller asks again.
	 */
	#install(epoch: Epoch, version: number, windows: WindowSet): boolean {
		if (this.#epoch !== epoch || this.#queryVersion !== version) return false;
		if (windows.revision < epoch.known) return false;
		epoch.known = windows.revision;
		this.#windows = windows;
		this.#generation += 1;
		this.#notify();
		return true;
	}

	/** One call per listener however many changes happen in this turn. */
	#notify(): void {
		if (this.#notifying) return;
		this.#notifying = true;
		queueMicrotask(() => {
			this.#notifying = false;
			for (const listener of [...this.#listeners]) listener();
		});
	}
}
