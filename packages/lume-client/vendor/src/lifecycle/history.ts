import type { OperationMap, SessionEntry } from "@repo/protocol";
import { type Connection, ProtocolRequestError } from "../connection/connection";
import type { Applied, OlderHistory, SessionViewState } from "../state/contracts";
import { applyEntryPage, historyCut, pruneTranscript } from "../state/history";
import { transcriptIndexOf } from "../state/transcript";
import type { ClientOptions } from "./contracts";
import { readOversizedEntry } from "./oversized-entry";

type EntriesInput = Omit<OperationMap["session.entries"]["input"], "sessionId" | "attachmentId">;
type EntriesPage = OperationMap["session.entries"]["result"];

/**
 * What history needs from its attachment. History never holds state: it reads the attachment's
 * current state and hands every change back through `apply`, so the attachment stays the only
 * publisher of `SessionViewState`.
 */
export interface AttachmentHistoryPort {
	sessionId(): string;
	/** The attachment's id now; the entry and asset requests name it. */
	attachmentId(): string;
	readonly connection: Pick<Connection, "request" | "maxFrameBytes">;
	/** Aborts when the attachment detaches: reads in flight stop and make no further request. */
	readonly signal: AbortSignal;
	readonly state: () => SessionViewState;
	readonly apply: (applied: Applied) => void;
	/** Read on every request, so the page size always follows the client's options. */
	readonly options: Pick<ClientOptions, "historyPageLimit" | "pageLimit">;
}

/**
 * Durable history of one attachment: the older cursor, tail and recovery loading, older paging,
 * and retention pruning. It owns the in-flight older page and prune and serializes them: a prune
 * moves the cursor, so an older page waits for it, and a prune never starts while either runs.
 */
export class AttachmentHistory {
	readonly #port: AttachmentHistoryPort;
	#olderCursor: string | undefined;
	/** The older page in flight; concurrent `loadOlder` calls share it. */
	#olderLoad: Promise<boolean> | undefined;
	/** The prune in flight; it moves the older cursor, so older pages wait for it. */
	#prune: Promise<boolean> | undefined;
	/** Counts Sessions held so far; a page read for an earlier one is dropped when it lands. */
	#generation = 0;
	/** Aborted by `reset`, so reads of the previous Session stop at their next range. */
	#generationStop = new AbortController();

	constructor(port: AttachmentHistoryPort) {
		this.#port = port;
	}

	/**
	 * The attachment now holds another Session: forget the older cursor and drop the page in
	 * flight, which read the previous Session, so the next `loadOlder` starts its own.
	 * `loadTail` loads the new one.
	 */
	reset(): void {
		this.#generation += 1;
		this.#generationStop.abort();
		this.#generationStop = new AbortController();
		this.#olderLoad = undefined;
		this.#olderCursor = undefined;
	}

	/** Load the durable tail and any older pages needed to present open pending input on attach. */
	async loadTail(): Promise<void> {
		const limit = this.#historyLimit;
		const page = await this.#readPage(limit === undefined ? {} : { limit });
		const items = [...(await this.#pageItems(page))];
		let cursor = page.nextCursor;
		const pending = new Set(this.#port.state().liveState.pendingInputs.map(({ id }) => id));
		// Resolve open prompts even when later operational entries pushed them out of the tail.
		for (const entry of items) pending.delete(entry.id);
		while (pending.size > 0 && cursor !== undefined) {
			const older = await this.#readPage({ ...(limit === undefined ? {} : { limit }), cursor });
			const olderItems = await this.#pageItems(older);
			items.unshift(...olderItems);
			for (const entry of olderItems) pending.delete(entry.id);
			cursor = older.nextCursor;
		}

		// A detach can land after the last range was read; a cancelled load publishes nothing.
		this.#port.signal.throwIfAborted();
		this.#olderCursor = cursor;
		this.#port.apply(
			withOlderHistory(
				applyEntryPage(this.#port.state(), this.#port.sessionId(), items),
				cursor === undefined
					? { status: "start", paged: false }
					: { status: "more", paged: true, ...unloadedBefore(page.total, items.length) },
			),
		);
	}

	/**
	 * Recovery reload: page newest-first until a page overlaps retained
	 * history (or durable origin), so a disconnected gap of any size merges
	 * completely in durable order. Pages are buffered and committed as ONE
	 * reconciled state change, so listeners never observe a transient
	 * wrong-order transcript mid-recovery.
	 */
	async loadUntilOverlap(): Promise<void> {
		const transcript = this.#port.state().transcript;
		const limit = this.#historyLimit;
		const buffered: SessionEntry[] = [];
		let cursor: string | undefined;
		let overlapped = false;
		let oldestCursor: string | undefined;
		let total: number | undefined;

		for (;;) {
			const page = await this.#readPage({
				...(limit === undefined ? {} : { limit }),
				...(cursor === undefined ? {} : { cursor }),
			});

			// prepend: each page is strictly older than the previous one
			const items = await this.#pageItems(page);
			buffered.unshift(...items);
			if (cursor === undefined) total = page.total;
			oldestCursor = page.nextCursor;
			overlapped = items.some((entry) => transcriptIndexOf(transcript, entry.id) >= 0);
			if (overlapped || page.nextCursor === undefined) break;
			cursor = page.nextCursor;
		}

		// As in `loadTail`, nothing is published for a load the attachment's detach cancelled.
		this.#port.signal.throwIfAborted();

		// overlap: retained history below the overlap is intact, so the existing
		// older cursor stays valid; otherwise recovery consumed down to the
		// oldest page fetched (or durable origin) and the cursor advances there
		const state = this.#port.state();
		const applied = applyEntryPage(state, this.#port.sessionId(), buffered);
		const head = state.transcript.at(0)?.anchor.entryId;
		if (overlapped && applied.state.transcript.at(0)?.anchor.entryId === head) {
			this.#port.apply(applied);
			return;
		}

		// Recovery read past the retained head (a page larger than a pruned tail): the loaded range
		// now starts at the oldest page fetched, contiguous to the newest entry.

		this.#olderCursor = oldestCursor;
		this.#port.apply(
			withOlderHistory(
				applied,
				oldestCursor === undefined
					? { status: "start", paged: state.olderHistory.paged }
					: {
							status: "more",
							paged: true,
							...unloadedBefore(total, applied.state.transcript.length),
						},
			),
		);
	}

	/** See `SessionAttachment.loadOlder`. */
	loadOlder(): Promise<boolean> {
		if (this.#olderLoad !== undefined) return this.#olderLoad;

		// Only this load clears the slot: after `reset` a newer load may occupy it.
		const load: Promise<boolean> = this.#loadOlderPage().finally(() => {
			if (this.#olderLoad === load) this.#olderLoad = undefined;
		});
		this.#olderLoad = load;
		return load;
	}

	/** See `SessionAttachment.pruneHistory`. */
	pruneHistory(options: { stillWanted?: () => boolean } = {}): Promise<boolean> {
		if (this.#olderLoad !== undefined || this.#prune !== undefined) return Promise.resolve(false);
		const cut = historyCut(this.#port.state());
		if (cut === undefined) return Promise.resolve(false);

		this.#prune = this.#pruneAt(cut, options.stillWanted)
			.catch(() => false)
			.finally(() => {
				this.#prune = undefined;
			});
		return this.#prune;
	}

	get #historyLimit(): number | undefined {
		return this.#port.options.historyPageLimit ?? this.#port.options.pageLimit;
	}

	async #loadOlderPage(): Promise<boolean> {
		// A prune moves the cursor; page from where it leaves it.
		await this.#prune;
		const cursor = this.#olderCursor;
		if (cursor === undefined) return false;

		const generation = this.#generation;
		const { unloaded } = this.#port.state().olderHistory;
		const counted = unloaded === undefined ? {} : { unloaded };
		this.#setOlderHistory({ status: "loading", paged: true, ...counted });

		let page: EntriesPage;
		let items: readonly SessionEntry[];
		try {
			const limit = this.#historyLimit;
			page = await this.#readPage({ ...(limit === undefined ? {} : { limit }), cursor });
			items = await this.#pageItems(page);
		} catch (error) {
			// A read the attachment or a reset cancelled is not a failure of the history.
			if (this.#generation !== generation || this.#port.signal.aborted) return false;
			const message = requestErrorMessage(error);
			this.#setOlderHistory({ status: "failed", paged: true, ...counted, error: message });
			throw error;
		}

		// The abort may land after the last range: publish only if the attachment still holds this read.
		if (this.#generation !== generation || this.#port.signal.aborted) return false;

		// Recovery moved the cursor while this page was read: it loaded at least this far back, so the
		// page only fills in entries and the cursor and status stay recovery's.
		if (this.#olderCursor !== cursor) {
			this.#port.apply(applyEntryPage(this.#port.state(), this.#port.sessionId(), items));
			return true;
		}

		this.#olderCursor = page.nextCursor;
		this.#port.apply(
			withOlderHistory(
				applyEntryPage(this.#port.state(), this.#port.sessionId(), items),
				page.nextCursor === undefined
					? { status: "start", paged: true, unloaded: 0 }
					: {
							status: "more",
							paged: true,
							...(unloaded === undefined ? {} : { unloaded: Math.max(0, unloaded - items.length) }),
						},
			),
		);
		return this.#olderCursor !== undefined || items.length > 0;
	}

	async #pruneAt(cut: number, stillWanted?: () => boolean): Promise<boolean> {
		const transcript = this.#port.state().transcript;
		const first = transcript.at(cut)?.anchor.entryId;
		const { status, unloaded: counted } = this.#port.state().olderHistory;
		// Everything before the transcript was loaded when no older entry exists.
		const unloaded = status === "start" ? 0 : counted;

		// The page that ends at the first retained entry holds only that entry (or describes it, when
		// it is oversized: the prune keeps the entry it has loaded and never reads it again), and its
		// cursor is the position before it: the cursor to everything the prune leaves out.
		const page = await this.#readPage(first === undefined ? {} : { through: first, limit: 1 });

		// The cut was chosen for this transcript: any change during the read (a commit, a checkpoint
		// whose kept tail the cut must now keep) needs a fresh cut.
		if (
			first === undefined ||
			this.#port.state().transcript !== transcript ||
			this.#port.signal.aborted ||
			page.nextCursor === undefined ||
			(page.oversized ?? page.items[0])?.id !== first ||
			stillWanted?.() === false
		)
			return false;

		this.#olderCursor = page.nextCursor;
		this.#port.apply(
			withOlderHistory(pruneTranscript(this.#port.state(), cut), {
				status: "more",
				paged: true,
				...(unloaded === undefined ? {} : { unloaded: unloaded + cut }),
			}),
		);
		return true;
	}

	/** The entries a page holds: its items, or the one entry its descriptor names, read in ranges. */
	async #pageItems(page: EntriesPage): Promise<readonly SessionEntry[]> {
		if (page.oversized === undefined) return page.items;

		const { connection, attachmentId } = this.#port;
		const resolve = (input: OperationMap["asset.resolve"]["input"]) =>
			connection.request("asset.resolve", input);
		const signal = AbortSignal.any([this.#port.signal, this.#generationStop.signal]);
		return [
			await readOversizedEntry(resolve, attachmentId(), page.oversized, {
				signal,
				...(connection.maxFrameBytes === undefined
					? {}
					: { maxFrameBytes: connection.maxFrameBytes }),
			}),
		];
	}

	#readPage(input?: EntriesInput): Promise<EntriesPage> {
		return this.#port.connection.request("session.entries", {
			...input,
			sessionId: this.#port.sessionId(),
			attachmentId: this.#port.attachmentId(),
		});
	}

	/**
	 * Explicit durable history pagination. An entry too large for a page arrives read in full as
	 * the page's only item, like any other.
	 */
	async entries(input?: EntriesInput): Promise<EntriesPage> {
		const page = await this.#readPage(input);
		if (page.oversized === undefined) return page;

		const { oversized: _, ...rest } = page;
		return { ...rest, items: await this.#pageItems(page) };
	}

	#setOlderHistory(olderHistory: OlderHistory): void {
		this.#port.apply(withOlderHistory({ state: this.#port.state(), changed: [] }, olderHistory));
	}
}

/** `applied` with the older history replaced; a change listeners hear about. */
function withOlderHistory(applied: Applied, olderHistory: OlderHistory): Applied {
	return {
		state: { ...applied.state, olderHistory },
		changed: [...applied.changed, "olderHistory"],
	};
}

/** Entries before a newest page of `count` items, when the server reported the Session total. */
function unloadedBefore(total: number | undefined, count: number): { unloaded?: number } {
	return total === undefined ? {} : { unloaded: Math.max(0, total - count) };
}

/** The message an older-page failure records: the protocol error's own message when it has one. */
function requestErrorMessage(error: unknown): string {
	if (error instanceof ProtocolRequestError) return error.error.message;
	return error instanceof Error ? error.message : String(error);
}
