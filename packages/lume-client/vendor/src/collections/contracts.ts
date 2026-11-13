import type {
	CollectionCancelResult,
	CollectionId,
	CollectionQuery,
	CollectionRow,
	CollectionWindow,
	ItemId,
	ItemSummary,
	OperationMap,
} from "@repo/protocol";

/**
 * A live, curated collection as one continuous list. Windows, paging, coalescing and resets are
 * hidden here: rows look as if the whole result were loaded, and `row` is `undefined` only while
 * the window holding an index is on its way.
 */
export interface CollectionView {
	readonly collection: CollectionId;
	readonly query: CollectionQuery;
	/** Why the host could not be reached, while the view retries; undefined while it serves. */
	readonly error?: unknown;
	/** Replaces the query; the anchor item keeps its place when it is still in the result. */
	setQuery(query: CollectionQuery): void;
	/** The first window has arrived. */
	readonly ready: boolean;
	/** Catch-up progress of this revision; rows and total remain partial while present. */
	readonly building?: CollectionWindow["building"];
	/**
	 * Moves whenever the rows are replaced by another result: a new revision, a new query or a
	 * reopened subscription. A window added to the same result leaves it, so indices read under one
	 * generation stay comparable until it moves.
	 */
	readonly generation: number;
	/** Rows in the currently known result, loaded or not; partial during catch-up. */
	readonly total: number;
	/** Some Sessions' rows are missing or not current, so counts are approximate. */
	readonly partial: boolean;
	/** `undefined` only while the window holding `index` is in flight. */
	row(index: number): CollectionRow | undefined;
	/** The row index in held windows; anchoring an already-held item retains it. */
	indexOf(id: ItemId): number | undefined;
	/** What the client shows now; the view loads windows around it ahead of need. */
	viewport(start: number, end: number): void;
	/** The item whose position the client keeps steady (its selection or the top visible row). */
	anchor(id: ItemId | undefined): void;
	/** Coalesced: one call per settled change batch. Returns the way to stop listening. */
	onChange(listener: () => void): () => void;
	summary(id: ItemId | undefined): Promise<ItemSummary>;
	/** Stops or kills the item's work; resolves with the host's answer, a refusal naming its reason. */
	cancel(id: ItemId): Promise<CollectionCancelResult>;
	close(): void;
}

type CollectionOperation = Extract<keyof OperationMap, `collection.${string}`>;

/**
 * What a view needs of the attachment it reads through: the attachment's current id is added to
 * every request, so a view survives the attachment being replaced.
 */
export interface CollectionPort {
	request<TOperation extends CollectionOperation>(
		op: TOperation,
		input: Omit<OperationMap[TOperation]["input"], "attachmentId">,
	): Promise<OperationMap[TOperation]["result"]>;
	/** Resolves after `ms`, or as soon as `signal` aborts. */
	sleep(ms: number, signal: AbortSignal): Promise<void>;
}
