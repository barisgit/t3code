import type { Json } from "@repo/data";
import { SESSION_WIRE_MAX_FRAME_BYTES } from "./host-data";
import { type SessionInfo, type SessionStatus, sessionStatuses } from "./session";

// What a client reads across Sessions, the same in process and over the wire: a page of Sessions,
// the feed of those that change, and a host's declared data.

/**
 * One condition of a State rule's or rollup measure's `where` on a payload path: a bare scalar is
 * equality; an object is exactly one operator, `eq` for equality with an object, an array or
 * `null`, `prefix` for a string starting with it, `present` for a path the payload has (a `null`
 * value included). A bare `null`, an array or another object is refused.
 */
export type RuleCondition<V = Json> =
	| Extract<V, string | number | boolean>
	| { readonly eq: V & Json; readonly prefix?: never; readonly present?: never }
	| { readonly present: true; readonly prefix?: never; readonly eq?: never }
	| (Extract<V, string> extends never
			? never
			: { readonly prefix: string; readonly eq?: never; readonly present?: never });

/** A `where`: payload paths to the conditions an entry's data must all meet. */
export type RuleWhere = Readonly<Record<string, RuleCondition>>;

/** A literal a rule's `set` writes, whatever the payload holds. */
export interface RuleLiteral {
	readonly value: Json;
}

/** A rule's `set`: value paths to a payload path, or to a literal. */
export type RuleSet = Readonly<Record<string, string | RuleLiteral>>;

/** Exact totals for a named State measure, in units of 10^-scale. */
export interface MeasureTotal {
	readonly own: bigint;
	/** Includes the Session's own total and all its descendants' totals. */
	readonly subtree: bigint;
	readonly scale: number;
	/** Present once the linked fork's inherited total is projected. */
	readonly inherited?: bigint;
}

/** Exact State totals by measure name. */
export type Totals<M extends string> = Record<M, MeasureTotal>;

/** Whether the index covers the selected Sessions. */
export interface StateReadiness {
	readonly behind: boolean;
	readonly coverage: { readonly done: number; readonly of: number };
	/** Why a point read of a declaration's own rows is behind, when known. */
	readonly reason?: "building" | "failed";
}

/** Reads never block on projection or rebuild. Unknown aggregate coverage is absent. */
export type StateRead<T> = Pick<StateReadiness, "behind" | "reason"> & {
	readonly value: T;
	readonly coverage?: StateReadiness["coverage"];
};

/** Exact totals for a State whose measure names are not known statically. */
export type StateTotals = Totals<string>;

export interface StateItemFacts<M extends string = string> {
	readonly own: StateReadiness;
	readonly totals?: Totals<M>;
}

/** Encoded JSON bytes of one version, retained with the feed item or while the row is current. */
export interface StateContent {
	readonly cursor: string;
	readonly bytes: number;
}

export type StateValue<T> = { readonly value: T } | { readonly content: StateContent };

/** An item's identity: its Session, key and the store-wide feed revision that published it. */
export interface StateItemIdentity {
	readonly session: string;
	readonly key: string;
	readonly revision: number;
}

export type StateListItem<T, M extends string = string> = StateValue<T> &
	StateItemIdentity &
	StateItemFacts<M>;

export interface StatePage<T, M extends string = string> {
	readonly items: readonly StateListItem<T, M>[];
	readonly cursor?: string;
}

/** A row change, or unchanged when only its totals or readiness changed. */
export type StateChange<T, M extends string = string> = (
	| StateValue<T>
	| { readonly removed: "deleted" | "filter-exit" }
	| { readonly unchanged: true }
) &
	StateItemIdentity &
	StateItemFacts<M>;

/**
 * Reconcile each (Session, key) by its highest revision, including removals. Paging may visit
 * a moving row twice or not at all; the feed after the snapshot reconciles both cases through
 * the last snapshot page's `through` revision.
 */
export type StateFollow<T, M extends string = string> =
	| { readonly kind: "reset" }
	| ({
			readonly kind: "snapshot";
			readonly revision: number;
			readonly through?: number;
			readonly cursor?: string;
	  } & StateRead<readonly StateListItem<T, M>[]>)
	| {
			readonly kind: "changes";
			readonly commit?: string;
			readonly items: readonly StateChange<T, M>[];
			readonly revision: number;
			readonly cursor: string;
	  };

/** A checkout as a list names it: the target holding its files and the folder there. */
export interface SessionCheckout {
	/** The target's full name, as the host names it (`laptop/ssh:build-box`). */
	readonly target: string;
	/** The absolute real path of the folder on the target. */
	readonly folder: string;
}

/**
 * A checkout as a client names it on an open or a list: without `target`, on the host's own
 * machine, which the host fills in, so a client need not know the host's name. What a host
 * records and lists is a `SessionCheckout`.
 */
export interface NamedCheckout {
	/**
	 * The host's own machine without it. An open also takes a unique alias of a target; a list
	 * takes the target's full id only, as a key holds it.
	 */
	readonly target?: string;
	readonly folder: string;
}

/**
 * Which Sessions `sessions.list` gives, in `order`, after `cursor`, at most `limit` (`SESSION_LIST_DEFAULT_LIMIT`
 * unless given).
 */
export interface SessionQuery {
	readonly parent?: string;
	readonly root?: string;
	/**
	 * The Sessions a host keyed with this workspace id (the roots and forks it opened in any of its
	 * checkouts), most recent first with `order: "recent"`; a Session created without it is never
	 * listed by it. The host lowers it to one key, so it takes no `checkout`, `parent` or `root`.
	 */
	readonly workspace?: string;
	/**
	 * The Sessions a host keyed with this checkout's target and folder (the roots and forks it
	 * opened there), as `workspace` lists its own; it takes no `workspace`, `parent` or `root`.
	 * Without a target it is the host's own machine's.
	 */
	readonly checkout?: NamedCheckout;
	readonly status?: SessionStatus;
	/** `id` unless given. */
	readonly order?: SessionOrder;
	/**
	 * A page's `cursor`: the page starts after it, in the query's order. In id order any Session id
	 * is one too.
	 */
	readonly cursor?: string | undefined;
	readonly limit?: number;
}

/**
 * How a list orders Sessions: `id`, ascending, or `recent`, the Session whose log was last written
 * first, as its store observed the writes, a tie by id, both descending. The store's own mark of
 * each write orders it, not `updatedAt`, which it need not equal; an unchanged store lists the same.
 */
export type SessionOrder = "id" | "recent";

/** Every `SessionOrder`. */
export const sessionOrders: Readonly<Record<SessionOrder, true>> = { id: true, recent: true };

/** A page of Sessions in its query's order. */
export interface SessionPage {
	readonly items: readonly SessionInfo[];
	/**
	 * Where the page's last Session stands (`cursorAfter`), given only when another Session follows,
	 * or, while an index rebuilt without the logs is caught up, a root whose log the page did not
	 * read, so the page after it may be empty; ask again with it as the query's `cursor`. Made from
	 * a row the page gave, it names nothing the reader was not shown.
	 */
	readonly cursor?: string;
}

/** A subtree's status counts and first page of selected descendants, from one catalog cut. */
export interface SessionSummaryQuery {
	/** An anchor whose descendants are selected; the anchor itself is excluded. */
	readonly within: string;
	/** Only started Call births in the subtree. */
	readonly born?: true;
	/** The page's statuses; this does not restrict the counts. */
	readonly statuses?: readonly SessionStatus[];
	readonly limit: number;
}

export interface SessionSummary {
	readonly counts: Readonly<Partial<Record<SessionStatus, number>>>;
	/** Lineage order, each descendant's depth relative to the anchor. */
	readonly items: readonly { readonly row: SessionInfo; readonly depth: number }[];
}

/** Checks and copies a summary query at the untyped edge. */
export function checkedSessionSummary(query: unknown): SessionSummaryQuery {
	if (query === null || typeof query !== "object" || Array.isArray(query))
		throw new TypeError("A summary needs a subtree and a page limit.");
	const { within, born, statuses, limit, ...rest } = query as Record<string, unknown>;
	if (Object.keys(rest).length > 0 || typeof within !== "string" || within === "")
		throw new TypeError("A summary's within field names its subtree.");
	if (born !== undefined && born !== true) throw new TypeError("A summary's born filter is true.");
	if (
		!Number.isInteger(limit) ||
		typeof limit !== "number" ||
		limit < 1 ||
		limit > SESSION_LIST_MAX_LIMIT
	)
		throw new TypeError(`A summary's limit is a whole number from 1 to ${SESSION_LIST_MAX_LIMIT}.`);
	if (
		statuses !== undefined &&
		(!Array.isArray(statuses) || statuses.length === 0 || !statuses.every(isSessionStatus))
	)
		throw new TypeError("A summary's statuses is a non-empty list of Session statuses.");
	return {
		within,
		limit,
		...(born === undefined ? {} : { born }),
		...(statuses === undefined ? {} : { statuses: [...new Set(statuses)] }),
	};
}

function isSessionStatus(status: unknown): status is SessionStatus {
	return typeof status === "string" && Object.hasOwn(sessionStatuses, status);
}

/** The fields of a row its place in a list depends on. */
export type Listed = Pick<SessionInfo, "id" | "position">;

/** A recent position: 20 digits of mark, a space, an id of at least one character. */
const RECENT_POSITION = /^\d{20} ./s;

/**
 * The `position` of the row of Session `id` whose last write its store marked `mark`: a number the
 * store never lowers for a later write, such as a file's modification time in nanoseconds or a
 * count of writes. The mark is zero-padded to 20 digits, then a space and the id, so text order
 * of positions is the recent order reversed and a store compares them as strings.
 */
export function recentPosition(mark: bigint, id: string): string {
	return `${mark.toString().padStart(20, "0")} ${id}`;
}

/**
 * The mark and id `recentPosition` made `position` of, for a store that compares positions
 * without building them; `undefined` for a string that is no position.
 */
export function readRecentPosition(
	position: string,
): { readonly mark: bigint; readonly id: string } | undefined {
	if (!isRecentPosition(position)) return undefined;
	return { mark: BigInt(position.slice(0, 20)), id: position.slice(21) };
}

/** True for a string `recentPosition` makes, which is every recent cursor a page gives. */
export function isRecentPosition(text: string): boolean {
	return RECENT_POSITION.test(text);
}

/**
 * The `cursor` of a page of `order` that ends at `row`: its id in id order, its `position` in
 * recent order. A client treats it as opaque.
 */
export function cursorAfter(row: Listed, order: SessionOrder = "id"): string {
	if (order === "id") return row.id;
	if (row.position === undefined)
		throw new TypeError(`The row of ${row.id} has no position in the recent order.`);
	return row.position;
}

/**
 * Negative when `a` lists before `b` in `order`, positive when after, `0` for one place: by id in
 * id order, by `position` (which holds the id) in recent order, both from one backend.
 */
export function compareRows(a: Listed, b: Listed, order: SessionOrder): number {
	const [first, second] = order === "id" ? [a.id, b.id] : [b.position ?? "", a.position ?? ""];
	if (first === second) return 0;
	return first < second ? -1 : 1;
}

/**
 * One item of the change feed: the Sessions that changed after the previous item, each as `list`
 * gives it, with its recent `position`, or a `reset`, after which a reader lists again. A Session may be given unchanged; none
 * that changed is missed. Resume after an item with `after: item.cursor`.
 */
export type SessionChange =
	| { readonly cursor: string; readonly sessions: readonly SessionInfo[] }
	| { readonly reset: true; readonly cursor: string };

/** One piece of a host's declared data: its key, the extension (or `host`) that added it, its value with every edit applied. */
export interface DataEntry {
	readonly key: string;
	readonly owner: string;
	readonly value: Json;
}

/** The page size of a list that gives no `limit`. */
export const SESSION_LIST_DEFAULT_LIMIT = 100;
/** The largest row count accepted by the shared list request contract; byte caps are separate. */
export const SESSION_LIST_MAX_LIMIT = 500;

const QUERY_FIELDS: Readonly<Record<keyof SessionQuery, true>> = {
	parent: true,
	root: true,
	workspace: true,
	checkout: true,
	status: true,
	order: true,
	cursor: true,
	limit: true,
};

/**
 * `query` with its `limit` filled in, or a `TypeError` naming what is wrong: a field it does not
 * have, an id, workspace or cursor that is not a string, a checkout that is not a folder and maybe
 * a target, a workspace or checkout beside another of them, a `parent` or `root`, a status or order
 * that is none, a recent cursor that
 * is no position, a limit outside 1 to `SESSION_LIST_MAX_LIMIT`. Every `Client` checks a list's query
 * with it, so in process and over the wire refuse alike.
 */
export function checkedSessionQuery(query: unknown): SessionQuery & { readonly limit: number } {
	if (query === undefined) return { limit: SESSION_LIST_DEFAULT_LIMIT };
	if (typeof query !== "object" || query === null || Array.isArray(query))
		throw new TypeError(
			"A list's query is an object of parent, root, workspace, checkout, status, order, cursor and limit.",
		);
	const fields = query as Readonly<Record<string, unknown>>;
	for (const field of Object.keys(fields))
		if (!Object.hasOwn(QUERY_FIELDS, field))
			throw new TypeError(`${field} is no field of a list's query.`);
	for (const field of ["parent", "root", "cursor"] as const)
		if (fields[field] !== undefined && typeof fields[field] !== "string")
			throw new TypeError(`A list's ${field} is a Session id.`);
	const checkout = checkedPlace(fields);
	const { status, order, cursor, limit = SESSION_LIST_DEFAULT_LIMIT } = fields;
	if (
		status !== undefined &&
		(typeof status !== "string" || !Object.hasOwn(sessionStatuses, status))
	)
		throw new TypeError(`A list's status is one of ${Object.keys(sessionStatuses).join(", ")}.`);
	if (order !== undefined && (typeof order !== "string" || !Object.hasOwn(sessionOrders, order)))
		throw new TypeError(`A list's order is one of ${Object.keys(sessionOrders).join(", ")}.`);
	if (order === "recent" && typeof cursor === "string" && !isRecentPosition(cursor))
		throw new TypeError("A recent list's cursor is one a recent page gave.");
	if (
		typeof limit !== "number" ||
		!Number.isInteger(limit) ||
		limit < 1 ||
		limit > SESSION_LIST_MAX_LIMIT
	)
		throw new TypeError(`A list's limit is a whole number from 1 to ${SESSION_LIST_MAX_LIMIT}.`);
	return { ...(fields as SessionQuery), ...(checkout === undefined ? {} : { checkout }), limit };
}

/**
 * The query's checkout, copied, after its `workspace` and `checkout` are checked. Each lowers to
 * one key a host lists from its own range, so a list reads at most one of them and no family
 * filter beside it.
 */
function checkedPlace(fields: Readonly<Record<string, unknown>>): NamedCheckout | undefined {
	const { workspace, checkout, parent, root } = fields;
	if (workspace !== undefined && typeof workspace !== "string")
		throw new TypeError("A list's workspace is a string.");
	if (workspace !== undefined && checkout !== undefined)
		throw new TypeError("A list takes a workspace or a checkout, not both.");
	const place = workspace ?? checkout;
	if (place !== undefined && (parent !== undefined || root !== undefined))
		throw new TypeError(
			`A list's ${workspace === undefined ? "checkout" : "workspace"} takes no parent or root.`,
		);
	if (checkout === undefined) return undefined;
	const fieldsOf = typeof checkout === "object" && checkout !== null && !Array.isArray(checkout);
	const { target, folder, ...rest } = fieldsOf ? (checkout as Record<string, unknown>) : {};
	if (
		!fieldsOf ||
		(target !== undefined && typeof target !== "string") ||
		typeof folder !== "string" ||
		Object.keys(rest).length > 0
	)
		throw new TypeError(
			"A list's checkout is an object of a folder and maybe a target, each a string.",
		);
	return target === undefined ? { folder } : { target, folder };
}

const utf8 = new TextEncoder();

/**
 * The bytes `result`, a State read result, takes in a frame: the UTF-8 length of its JSON, a
 * `bigint` (a total) written as its decimal string, as the wire encodes it. A read's `maxBytes`
 * bounds this, so the kernel that fits a page and the wire that frames it count alike.
 */
export function readResultBytes(result: unknown): number {
	return utf8.encode(JSON.stringify(result, bigintDecimal)).byteLength;
}

function bigintDecimal(_key: string, value: unknown): unknown {
	return typeof value === "bigint" ? value.toString(10) : value;
}

/** What a `media.read` answer's frame keeps beside the base64: its `{"id":…,"value":"…"}` envelope. */
const MEDIA_READ_ENVELOPE_BYTES = 1024;

/**
 * The most bytes one `media.read` answers: as many whole base64 quanta (3 bytes in 4 characters)
 * as fit a default Session wire frame (`SESSION_WIRE_MAX_FRAME_BYTES`) beside the answer's
 * envelope, so a read the host answers also crosses the wire. 6,290,688 bytes at an 8 MiB frame.
 */
export const MEDIA_READ_MAX_BYTES =
	Math.floor((SESSION_WIRE_MAX_FRAME_BYTES - MEDIA_READ_ENVELOPE_BYTES) / 4) * 3;

/** One stored media item of a Session's family, named as a `media` part names it. */
export interface MediaQuery {
	readonly session: string;
	readonly ref: string;
}

/** Reads the media a Session's messages name by reference. */
export interface MediaClient {
	/**
	 * The bytes `ref` names in the family of `session`, or of a source a fork of it links. Refused
	 * as a {@link MediaReadError}: `unavailable` when the host stores no media, `not-found` when the
	 * family holds no such media, `too-large` over {@link MEDIA_READ_MAX_BYTES}. Over a connection
	 * the refusal is a `RemoteError` whose code is the reason, and a Session out of the caller's
	 * reach is refused `unauthorized`.
	 */
	read(query: MediaQuery): Promise<Uint8Array>;
}

/** Why `media.read` gave no bytes; each is the wire error code of the same name. */
export type MediaReadRefusal = "unavailable" | "not-found" | "too-large";

/** A refused `media.read`. */
export class MediaReadError extends Error {
	readonly reason: MediaReadRefusal;

	constructor(reason: MediaReadRefusal, message: string) {
		super(message);
		this.name = "MediaReadError";
		this.reason = reason;
	}
}

/** The media of a client whose backend stores none: every read is refused `unavailable`. */
export const noMedia: { readonly media: MediaClient } = {
	media: {
		read: async () => {
			throw new MediaReadError("unavailable", "This host stores no media.");
		},
	},
};
