import type { NeedsYouSets } from "../session/counted-label";
import type { TextSpan, ToolProgressFact } from "../session/tool-activity";

/**
 * The collections a host can serve. A host advertises the ones it serves for an attachment in
 * `AttachmentSnapshot.collections`; the set grows additively.
 */
export const COLLECTION_IDS = ["family", "calls"] as const;

export type CollectionId = (typeof COLLECTION_IDS)[number];

/**
 * A host item id: opaque and stable for the item's whole life (a call keeps it from its start,
 * through its release to the background, to its end). Clients compare and store it, never parse it:
 * the Session an item stands for is named by its `detail` ref, not by its id.
 */
export type ItemId = string & { readonly __brand: "ItemId" };

export const ITEM_STATUSES = [
	"queued",
	"working",
	"waiting",
	"done",
	"failed",
	"stopped",
	"lost",
] as const;

export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** What the selected item's detail pane shows; derived by the host from the item's identity. */
export type ItemDetailRef =
	/** The transcript of a Session, read through the preview attach and entries operations. */
	| { readonly kind: "transcript"; readonly sessionId: string }
	/**
	 * A call's output, read with `session.readOutput`: `sessionId` is its `ownerSessionId`, and
	 * `outputId` is absent while no stored output exists.
	 */
	| {
			readonly kind: "output";
			readonly sessionId: string;
			readonly callId: string;
			readonly outputId?: string;
			/** Retained nested preview in one carrier; read with `session.entries({ through: entryId, limit: 1 })`. */
			readonly result?: {
				readonly sessionId: string;
				readonly entryId: string;
				readonly toolCallId: string;
			};
	  }
	/**
	 * The result of a call that stored no output, read from the entries of `sessionId`: the result
	 * of `toolCallId`, the call that the entry `entryId` started, which is the `call_end` entry for
	 * a call that was released or ran inside a released call, else its result in the step. The
	 * entries hold it only once the call ended.
	 */
	| {
			readonly kind: "result";
			readonly sessionId: string;
			readonly entryId: string;
			readonly toolCallId: string;
	  };

/** One item in any collection: metadata and detail locators, never output text. */
export interface CollectionItem {
	readonly id: ItemId;
	/** Absent at the collection's top level. */
	readonly parent?: ItemId;
	/** The child Session's title or the link's label; a call's summary for calls. */
	readonly title: string;
	/**
	 * `title` in pieces, some coloured. An agent's title is one piece in the colour of its role; a
	 * call's pieces are exactly what the tool card of the call draws for its label
	 * (`ToolActivityFact.labelSpans`). The texts concatenate to `title`; absent when nothing in the
	 * title carries a colour.
	 */
	readonly titleSpans?: readonly TextSpan[];
	/** Displayed data such as an agent's role or a tool name; a client never interprets it. */
	readonly label?: string;
	readonly status: ItemStatus;
	/** Ended, and its report has not reached the Session that started it. */
	readonly undelivered?: true;
	readonly needsYou?: NeedsYouSets;
	readonly progress?: ToolProgressFact;
	/** Epoch milliseconds; absent when unknown. */
	readonly startedAt?: number;
	/** Epoch milliseconds; absent while the item runs and when unknown, never a fabricated 0. */
	readonly endedAt?: number;
	readonly detail?: ItemDetailRef;
	/** Stop or Kill applies: `collection.cancel` can end the item. */
	readonly cancellable?: true;
}

/** The members of a parent that a query folds, counted by status. */
export interface FoldCounts {
	readonly total: number;
	readonly byStatus: Partial<Record<ItemStatus, number>>;
}

/**
 * A row in display order: depth-first, siblings in start order, never reordered by status; a
 * query with `order: "recent"` lists the siblings of every level running first, then the ended,
 * newest end first.
 */
export type CollectionRow =
	| {
			readonly kind: "item";
			/** Nesting level, 0 for an item at the collection's top level. */
			readonly depth: number;
			/** The last row among its siblings, for connectors. */
			readonly last: boolean;
			readonly item: CollectionItem;
			/**
			 * Present on the first member that expanding a fold revealed: the fold's id, from
			 * `CollectionQuery.expand`. The revealed members follow the other rows of their level,
			 * where the fold's row stood, so expanding moves no row that was shown and a client puts
			 * its selection on the row that carries this.
			 */
			readonly revealedBy?: ItemId;
	  }
	| {
			readonly kind: "fold";
			/** Passed in `CollectionQuery.expand` to show the folded members. */
			readonly id: ItemId;
			readonly parent?: ItemId;
			/** Nesting level of the folded members' siblings, 0 at the top level. */
			readonly depth: number;
			readonly last: boolean;
			readonly counts: FoldCounts;
	  };

/** Fixed typed filters; there is no query language. */
export interface CollectionQuery {
	/** Levels shown, 1 being the items directly below the collection root. */
	readonly depth: number | "all";
	/** Finished, delivered items fold under their parent. */
	readonly foldFinished: boolean;
	/** Only items with one of these statuses, and the ancestors that give them context. */
	readonly status?: readonly ItemStatus[];
	/** Folds or parents the user opened. */
	readonly expand?: readonly ItemId[];
	/**
	 * `"recent"`: among the siblings of every level, the running items first in start order, then
	 * the ones that ended, newest end first (by start when an item has no end, last when it has
	 * neither). An item is placed by its own state, not its children's. What shows and what folds
	 * does not change. Absent: siblings in start order.
	 */
	readonly order?: "recent";
}

/** Header facts of one item's Session, or of the attached Session. Unknown is absent. */
export interface ItemSummary {
	readonly sessionId?: string;
	readonly title: string;
	readonly status: ItemStatus;
	readonly startedAt?: number;
	readonly endedAt?: number;
	readonly model?: string;
	readonly usage?:
		| { readonly tokens: number; readonly costUsd?: number }
		| "building"
		| "unavailable";
	/** The latest progress or the current tool. */
	readonly phase?: string;
	/** The first line of a failure. */
	readonly error?: string;
	readonly cwd?: string;
}

/** Most rows one window holds. */
export const COLLECTION_WINDOW_ROWS = 1_000;

/**
 * Where a window starts. Ids name positions in the host's result, so a change between two
 * requests cannot shift rows; `index` is the one positional request, for a jump to a scrollbar
 * position, and answers from the current revision.
 */
export type CollectionWindowAt =
	| { readonly kind: "start" }
	/** The window holds `id` near its middle; the first window when `id` is not in the result. */
	| { readonly kind: "around"; readonly id: ItemId }
	/** The rows after `id`. */
	| { readonly kind: "after"; readonly id: ItemId }
	/** The rows before `id`. */
	| { readonly kind: "before"; readonly id: ItemId }
	| { readonly kind: "index"; readonly index: number };

/**
 * A stretch of rows of one revision, retaining readable rows while contributions are partial. Windows
 * with the same `revision` are consistent with each other; a window with a newer one replaces
 * what a client holds of older ones.
 */
export interface CollectionWindow {
	/** Some Sessions' rows are missing or not yet current (building, repairing, or unreadable).
	 * Readable rows remain usable; `total` is an estimate, not an exact count or lower bound. */
	readonly partial?: true;
	readonly revision: number;
	/** Rows in the known result; an estimate while `partial` or `building` is set. */
	readonly total: number;
	/** The index of `rows[0]` in this revision. */
	readonly start: number;
	readonly rows: readonly CollectionRow[];
	/** Source reads still catching up. Absent only when complete; failures retain partial rows. */
	readonly building?: {
		readonly completed: number;
		readonly pending: number;
		/** Some rows could not be read. Diagnostic details stay in host logs. */
		readonly failed?: true;
	};
}

export interface CollectionOpenInput {
	readonly attachmentId: string;
	readonly collection: CollectionId;
	readonly query: CollectionQuery;
	readonly at?: CollectionWindowAt;
}

export interface CollectionOpenResult {
	readonly subscriptionId: string;
	readonly window: CollectionWindow;
}

export interface CollectionSetQueryInput {
	readonly attachmentId: string;
	readonly subscriptionId: string;
	readonly query: CollectionQuery;
	readonly at?: CollectionWindowAt;
}

export interface CollectionWindowInput {
	readonly attachmentId: string;
	readonly subscriptionId: string;
	readonly at: CollectionWindowAt;
}

/**
 * Resolves with the subscription's revision once it passes `revision`, or with the same revision
 * after a wait the host bounds; a client asks again at once. Changes inside one settle interval
 * are coalesced into one answer.
 */
export interface CollectionChangesInput {
	readonly attachmentId: string;
	readonly subscriptionId: string;
	readonly revision: number;
}

export interface CollectionChangesResult {
	readonly revision: number;
	/** The subscription ended (closed, or its attachment detached): do not ask again. */
	readonly closed?: true;
}

export interface CollectionSummaryInput {
	readonly attachmentId: string;
	readonly subscriptionId: string;
	/** Absent: the attached Session. */
	readonly item?: ItemId;
}

export interface CollectionCancelInput {
	readonly attachmentId: string;
	readonly subscriptionId: string;
	readonly item: ItemId;
}

/**
 * What the host answered to a cancel. A refusal says why in a sentence a client can show: the
 * item had already ended, does not accept cancellation, or its work could not be reached.
 */
export type CollectionCancelResult =
	| { readonly cancelled: true }
	| { readonly cancelled: false; readonly reason: string };

export interface CollectionCloseInput {
	readonly attachmentId: string;
	readonly subscriptionId: string;
}

export interface CollectionCloseResult {
	readonly closed: true;
}

/** The `collection.*` operations, in the order the protocol lists them. */
export const COLLECTION_OPERATIONS = [
	"collection.open",
	"collection.setQuery",
	"collection.window",
	"collection.changes",
	"collection.summary",
	"collection.cancel",
	"collection.close",
] as const;

/** The `collection.*` entries of `OperationMap`. */
export interface CollectionOperationMap {
	readonly "collection.open": {
		readonly input: CollectionOpenInput;
		readonly result: CollectionOpenResult;
	};
	readonly "collection.setQuery": {
		readonly input: CollectionSetQueryInput;
		readonly result: CollectionWindow;
	};
	readonly "collection.window": {
		readonly input: CollectionWindowInput;
		readonly result: CollectionWindow;
	};
	readonly "collection.changes": {
		readonly input: CollectionChangesInput;
		readonly result: CollectionChangesResult;
	};
	readonly "collection.summary": {
		readonly input: CollectionSummaryInput;
		readonly result: ItemSummary;
	};
	readonly "collection.cancel": {
		readonly input: CollectionCancelInput;
		readonly result: CollectionCancelResult;
	};
	readonly "collection.close": {
		readonly input: CollectionCloseInput;
		readonly result: CollectionCloseResult;
	};
}
