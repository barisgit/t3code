import type { AssetScope } from "../primitives/assets";
import type {
	Item,
	ItemChangeResult,
	ItemGetResult,
	ItemInputAnswer,
	ItemPage,
	ItemPageCursor,
	ItemScope,
} from "../session/items";
import type { SessionId } from "../session/session";

/** An item of a Session, named the way every item operation names one. */
export interface ItemRef {
	readonly sessionId: SessionId;
	readonly itemId: Item["id"];
}

/**
 * `limit` is 1 to `ITEM_PAGE_LIMIT` and defaults to it. `scope` defaults to `own`; `tree` asks
 * for items of the Session and its descendants. Both scopes accept a continuation `cursor`. A peer below
 * minor 4 ignores `scope`, so a sender checks `peerSupports(hello, "itemsTree")` first.
 */
export interface ItemsListInput {
	readonly sessionId: SessionId;
	readonly scope?: ItemScope;
	readonly limit?: number;
	readonly cursor?: ItemPageCursor;
}

/** Answers by one-based input position; `comment` is free text for the opener. */
export interface ItemsAnswerInput extends ItemRef {
	readonly answers: readonly ItemInputAnswer[];
	readonly comment?: string;
	/** Required with answer images: a live, non-preview attachment to the target Session. */
	readonly scope?: AssetScope;
}

/** The item operations of `OperationMap`. */
export interface ItemOperations {
	/** Lists the open items of a Session, or of its tree, oldest first. */
	readonly "items.list": { readonly input: ItemsListInput; readonly result: ItemPage };
	/** Reads an item, open or closed, without changing it. */
	readonly "items.get": { readonly input: ItemRef; readonly result: ItemGetResult };
	/**
	 * Records answers by input position and an optional comment; the answer that completes the
	 * required inputs settles the item. The host opens a Session no client has open to serve it.
	 */
	readonly "items.answer": { readonly input: ItemsAnswerInput; readonly result: ItemChangeResult };
	/** Closes the item without an answer; partial answers are kept in the outcome. */
	readonly "items.dismiss": { readonly input: ItemRef; readonly result: ItemChangeResult };
}
