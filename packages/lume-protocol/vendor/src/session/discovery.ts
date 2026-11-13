import type { AssetRef } from "../primitives/assets";
import type { WorkspaceRef } from "../primitives/workspace";
import type {
	EntryAnchor,
	EntryId,
	EntryPageCursor,
	SessionEntry,
	SessionEntryKind,
	SessionId,
	SessionPageCursor,
	SessionState,
} from "./session";

export interface SessionDescriptor {
	readonly sessionId: SessionId;
	/**
	 * The name a user or an extension gave the Session with `session.rename`: one line of at most
	 * `SESSION_NAME_MAX_LENGTH` code points. Absent when it has none; a branch does not inherit it.
	 */
	readonly name?: string;
	/** Stable normalized first-user-message title, at most 80 Unicode code points. */
	readonly title?: string;
	/** Committed visible user inputs in logical history, including inherited and steering inputs. */
	readonly userMessageCount?: number;
	/** Host-local observation sampled on discovery reads; absent when this host has not loaded it. */
	readonly workState?: {
		readonly state: SessionState;
		/** Tracked background calls, including services and completions awaiting durable reporting. */
		readonly backgroundCallCount: number;
		/** Queued undelivered reports, not an inference from the Session's waiting state. */
		readonly pendingReportCount: number;
	};
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly parent?: EntryAnchor;
	/**
	 * The root of the Session's family, recorded at creation and never changed: its own id for a
	 * root and for a fork, which starts a family of its own although it keeps its source as `parent`;
	 * otherwise the family root of its parent. Every Session id a client learns comes with it,
	 * because a client opens one connection per family and names the family's root in its claims.
	 */
	readonly familyRootSessionId: SessionId;
	readonly workspace?: WorkspaceRef;
	/** Absent for ordinary Sessions. */
	readonly origin?: SessionOrigin;
	/**
	 * On a loaded executor-origin Session the host reports: the ids of the Sessions above `parent`,
	 * nearest first, ending at the first Session that is not executor-origin, as the host knew them
	 * in memory when it loaded this Session. It lets a client attribute this Session's work to those
	 * ancestors after an intermediate child has finished and left the catalog. Absent when `parent`
	 * is itself that first ordinary Session.
	 */
	readonly ancestry?: readonly SessionId[];
	readonly latestCommitted: EntryAnchor;
	readonly entryCount?: number;
	/**
	 * Only on `session.get` of a top-level Session: the active Session of its family, which opening
	 * the family attaches. Absent for an executor-origin Session.
	 */
	readonly activeSessionId?: SessionId;
}

/**
 * `executor`: a child an executor created to run one execution. `session.list` and
 * `session.search` leave such Sessions out; `session.get`, `session.attach`, `session.entries`
 * and the app catalog still return them.
 */
export type SessionOrigin = "executor";

export interface SessionPage {
	readonly items: readonly SessionDescriptor[];
	readonly nextCursor?: SessionPageCursor;
}
export type SessionListScope =
	| { readonly kind: "flat" }
	| { readonly kind: "roots" }
	| { readonly kind: "children"; readonly parentSessionId: SessionId };
export interface SessionFamilyHit {
	readonly root: SessionDescriptor;
	readonly representative: SessionDescriptor;
}
export interface SessionFamilyPage {
	readonly items: readonly SessionFamilyHit[];
	readonly nextCursor?: SessionPageCursor;
}

export interface BoundedPage<TItem, TCursor extends string = string> {
	readonly items: readonly TItem[];
	readonly nextCursor?: TCursor;
}

/**
 * The encoded bytes a `session.entries` page may carry: half of the client's 8 MiB frame cap, so
 * the response envelope and the host's size estimate cannot push a frame past it.
 */
export const SESSION_ENTRIES_PAGE_BYTES = 4 * 1024 * 1024;

export interface EntryPage extends BoundedPage<SessionEntry, EntryPageCursor> {
	/**
	 * Entries in the Session when the page was read, when the server knows it without extra
	 * work. Pages read without a cursor carry it, so a client can tell how much older history
	 * remains before the page.
	 */
	readonly total?: number;
	/**
	 * Set only when the page's one record encodes beyond `SESSION_ENTRIES_PAGE_BYTES`: `items` is
	 * then empty and `nextCursor` continues below that record.
	 */
	readonly oversized?: EntryDescriptor;
}

/**
 * A record too large for a page, standing in for it. `content` is an Asset reference that
 * `asset.resolve` reads by range through an attachment of the same Session; it holds the record's
 * `bytes` as the wire JSON of the entry.
 */
export interface EntryDescriptor {
	readonly id: EntryId;
	readonly kind: SessionEntryKind;
	readonly bytes: number;
	readonly content: AssetRef;
}
