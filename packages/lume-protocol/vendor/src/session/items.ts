/**
 * Open items: durable questions a Session holds for a person, answerable by Session id and item id
 * from any client. An item is a title and an ordered list of blocks with closed field types, never
 * UIR, so every frontend and channel can degrade it. The host validates items and answers (the
 * bounds live in `agent-core`); these are the plain shapes every layer shares.
 *
 * Evolution is additive: a reader SHALL show a block kind it does not know as nothing and an input
 * whose field type it does not know as unanswerable text, rather than fail. The types above the
 * `Observed` ones are what a producer writes and the host validates; what a reader decodes from
 * the wire is the `Observed` twin, which also admits a block, field or answer of a newer version.
 */

import type { AssetInputPart } from "../primitives/assets";

/** A Markdown block. Media the opener referenced is stored as `asset://` references, never paths. */
export interface ItemMarkdownBlock {
	readonly kind: "markdown";
	readonly text: string;
}

/** One option of a `choice` field. */
export interface ItemChoiceOption {
	readonly label: string;
	readonly description?: string;
}

/**
 * A field type. `choice` selects one option, or several when `multiple`; `other` offers free text
 * that replaces the selection. `text` takes a non-blank string. `confirm` takes a boolean.
 */
export type ItemField =
	| {
			readonly type: "choice";
			readonly options: readonly ItemChoiceOption[];
			readonly multiple?: boolean;
			readonly other?: boolean;
	  }
	| { readonly type: "text"; readonly multiline?: boolean }
	| { readonly type: "confirm" };

/**
 * An answer to one input. `selected` holds zero-based indexes into the choice's options; `other`
 * is the free text that replaces a selection when the choice offers it. Text and Other may carry
 * ordered, immutable image asset parts; images make an empty string a complete answer.
 */
export type ItemAnswer =
	| { readonly selected: readonly number[] }
	| { readonly other: string; readonly images?: readonly AssetInputPart[] }
	| { readonly text: string; readonly images?: readonly AssetInputPart[] }
	| { readonly confirmed: boolean };

/**
 * An input block. `default` is a value the field accepts and counts as no answer until a client
 * submits it. An input is required unless `optional` is true.
 */
export interface ItemInputBlock {
	readonly kind: "input";
	readonly header: string;
	readonly prompt: string;
	readonly field: ItemField;
	readonly default?: ItemAnswer;
	readonly optional?: boolean;
}

export type ItemBlock = ItemMarkdownBlock | ItemInputBlock;

/**
 * A block of a kind this version does not know; a reader shows it as nothing. The schema cannot
 * exclude the known kinds, so a known kind with a wrong shape is read as this too.
 */
export interface ItemUnknownBlock {
	readonly kind: string & {};
	readonly [key: string]: unknown;
}

/** A field type this version does not know; a reader shows its input as unanswerable text. */
export interface ItemUnknownField {
	readonly type: string & {};
	readonly [key: string]: unknown;
}

/** The answer to a field of a type this version does not know. */
export interface ItemUnknownAnswer {
	readonly [key: string]: unknown;
}

export type ObservedItemField = ItemField | ItemUnknownField;

export type ObservedItemAnswer = ItemAnswer | ItemUnknownAnswer;

/** `ItemInputBlock` as a reader decodes it: its field, and so its default, may be newer. */
export interface ObservedItemInputBlock {
	readonly kind: "input";
	readonly header: string;
	readonly prompt: string;
	readonly field: ObservedItemField;
	readonly default?: ObservedItemAnswer;
	readonly optional?: boolean;
}

/** `ItemBlock` as a reader decodes it. Narrow with `isKnownItemBlock` before reading a block. */
export type ObservedItemBlock = ItemMarkdownBlock | ObservedItemInputBlock | ItemUnknownBlock;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value` is absent or of `type`: the check for an optional property. */
const absentOr = (value: unknown, type: "boolean" | "string"): boolean =>
	value === undefined || typeof value === type;

/**
 * Whether this version knows `block`: its kind and the shape of that kind. A block of a known kind
 * with a wrong shape is not known, as the wire cannot exclude it (see {@link ItemUnknownBlock}); a
 * known input still has a field whose type may be unknown, which `isKnownItemField` tells.
 */
export function isKnownItemBlock(
	block: ObservedItemBlock,
): block is ItemMarkdownBlock | ObservedItemInputBlock {
	// Read as a record: the wire may carry any shape under a known kind, whatever the type says.
	const value: unknown = block;
	if (!isRecord(value)) return false;
	if (value.kind === "markdown") return typeof value.text === "string";
	if (value.kind !== "input") return false;
	return (
		typeof value.header === "string" &&
		typeof value.prompt === "string" &&
		isRecord(value.field) &&
		typeof value.field.type === "string" &&
		(value.default === undefined || isRecord(value.default)) &&
		absentOr(value.optional, "boolean")
	);
}

/** Whether this version knows `field`: its type and the shape of that type. */
export function isKnownItemField(field: ObservedItemField): field is ItemField {
	const value: unknown = field;
	if (!isRecord(value)) return false;
	switch (value.type) {
		case "choice":
			return (
				Array.isArray(value.options) &&
				value.options.every(
					(option: unknown) =>
						isRecord(option) &&
						typeof option.label === "string" &&
						absentOr(option.description, "string"),
				) &&
				absentOr(value.multiple, "boolean") &&
				absentOr(value.other, "boolean")
			);
		case "text":
			return absentOr(value.multiline, "boolean");
		case "confirm":
			return true;
		default:
			return false;
	}
}

/** What an opener supplies; the core assigns the id and records the opener. */
export interface ItemContent {
	readonly title: string;
	readonly blocks: readonly ItemBlock[];
}

export const ITEM_STATES = ["open", "answered", "dismissed", "withdrawn", "cancelled"] as const;

/** `open`, or the one terminal state the item reached first. */
export type ItemState = (typeof ITEM_STATES)[number];

export type ItemTerminalState = Exclude<ItemState, "open">;

/**
 * Who opened an item, recorded by the runtime from the invocation context; an opener never
 * supplies it. `toolId` (`<origin>:<name>`) and `callId` (`c<N>`) are present when a tool call
 * opened the item.
 */
export interface ItemOpener {
	readonly extensionId: string;
	readonly toolId?: string;
	readonly callId?: string;
}

/**
 * The answer to the input at `input`, its one-based position among the item's inputs (`q12.1` is
 * input 1 of item `q12`); Markdown blocks do not count.
 */
export interface ItemInputAnswer {
	readonly input: number;
	readonly answer: ItemAnswer;
}

/** An item as the host holds it: its content, opener, and the answers recorded so far. */
export interface Item extends ItemContent {
	/** `q<N>`, local to the Session that opened the item and never reused. */
	readonly id: string;
	readonly opener: ItemOpener;
	/** True when the item blocks the opener's call and is cancelled when that call ends. */
	readonly blocking: boolean;
	readonly openedAt: string;
	readonly state: ItemState;
	readonly answers: readonly ItemInputAnswer[];
	readonly comment?: string;
}

/** `ItemInputAnswer` as a reader decodes it. */
export interface ObservedItemInputAnswer {
	readonly input: number;
	readonly answer: ObservedItemAnswer;
}

/** `Item` as a reader decodes it: the item events and the item operations carry this. */
export interface ObservedItem {
	readonly id: string;
	readonly title: string;
	readonly blocks: readonly ObservedItemBlock[];
	readonly opener: ItemOpener;
	readonly blocking: boolean;
	readonly openedAt: string;
	readonly state: ItemState;
	readonly answers: readonly ObservedItemInputAnswer[];
	readonly comment?: string;
}

/**
 * The record of a closed item, complete enough that the opener's handler and a client describe it
 * after a restart without reading the item again: the inputs carry their headers, prompts and
 * fields (option labels included) beside the answers by input position.
 */
export interface ItemOutcome {
	readonly itemId: string;
	readonly title: string;
	readonly state: ItemTerminalState;
	readonly inputs: readonly ItemInputBlock[];
	readonly answers: readonly ItemInputAnswer[];
	readonly comment?: string;
	readonly opener: ItemOpener;
	readonly closedAt: string;
}

/** `ItemOutcome` as a reader decodes it. */
export interface ObservedItemOutcome {
	readonly itemId: string;
	readonly title: string;
	readonly state: ItemTerminalState;
	readonly inputs: readonly ObservedItemInputBlock[];
	readonly answers: readonly ObservedItemInputAnswer[];
	readonly comment?: string;
	readonly opener: ItemOpener;
	readonly closedAt: string;
}

export const ITEM_REASON_CODES = [
	"invalid",
	"blank",
	"too_long",
	"too_many",
	"too_large",
	"unknown_input",
	"not_offered",
	"no_answers",
	"duplicate",
	"limit",
	"needs_call",
] as const;

/**
 * Why the host refused an item or an answer: `invalid` is a wrong shape or a value the field does
 * not accept, `blank`/`too_long`/`too_many`/`too_large` a broken bound, `unknown_input` an answer
 * for a position the item lacks, `not_offered` free text for a choice without `other`,
 * `no_answers` an operation without any, `duplicate` one position answered twice in one
 * operation, `limit` a Session already holding its open items, and `needs_call` a blocking item
 * whose opener names no call.
 */
export type ItemReasonCode = (typeof ITEM_REASON_CODES)[number];

/** One refusal. `path` names the offending part, such as `blocks[2].header` or `answers[0]`. */
export interface ItemReason {
	readonly path: string;
	readonly code: ItemReasonCode;
	readonly message: string;
}

/** The most items one `items.list` page holds; a request may ask for fewer. */
export const ITEM_PAGE_LIMIT = 50;

/** Opaque: where the next `items.list` page continues. */
export type ItemPageCursor = string;

/** What `items.list` lists: the Session's own open items, or those of the Session and every descendant. */
export const ITEM_SCOPES = ["own", "tree"] as const;

export type ItemScope = (typeof ITEM_SCOPES)[number];

/**
 * An open item with the Session that holds it. Item ids are local to a Session (`q1` repeats), so
 * a client keys a listed item by `(sessionId, id)`.
 */
export interface ListedItem extends ObservedItem {
	readonly sessionId: string;
}

/**
 * One bounded page of open items, oldest first. Both scopes follow `nextCursor` until absent.
 * `total` counts the full selected union, not only the page.
 *
 * `complete` is `false` on a `tree` page answered before the host could read the whole tree: its
 * totals are still being built or a Session below could not be read. The page then holds what the
 * host knew. The listing starts the retry of the failed reads; `items_tree_changed` follows when
 * they succeed, and listing again returns the complete page. Absent means complete.
 */
export interface ItemPage {
	readonly items: readonly ListedItem[];
	readonly nextCursor?: ItemPageCursor;
	readonly total?: number;
	readonly complete?: boolean;
	/** Some Sessions' contributions are missing or not yet current (building, repairing, or
	 * unreadable). Rows remain usable; `total` is an estimate, not an exact count. */
	readonly partial?: true;
}

/**
 * An item as it stands: open with the answers recorded so far, or closed with its recorded
 * outcome. A closed item is kept as the outcome alone, so a reader needs nothing else of it.
 */
export type ItemStanding =
	| { readonly status: "open"; readonly item: ObservedItem }
	| { readonly status: "closed"; readonly outcome: ObservedItemOutcome };

/**
 * What answering or dismissing an item did. `recorded` means the entry is durable and carries the
 * item as it now stands, so a caller sees a partial answer or the item settling without predicting
 * it. `already_closed` carries the outcome recorded by whoever closed it first, a resend of the
 * winning operation included. `invalid` stored nothing. `not_found`: the Session holds no such
 * item.
 */
export type ItemChangeResult =
	| { readonly result: "recorded"; readonly standing: ItemStanding }
	| { readonly result: "already_closed"; readonly outcome: ObservedItemOutcome }
	| { readonly result: "invalid"; readonly reasons: readonly ItemReason[] }
	| { readonly result: "not_found" };

/** What reading an item returned; nothing is changed. */
export type ItemGetResult =
	| { readonly result: "found"; readonly standing: ItemStanding }
	| { readonly result: "not_found" };
