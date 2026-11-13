import type { SessionId } from "./session";

/** A message the user typed in a Session of a family tree. */
export interface SessionTreeMessage {
	readonly entryId: string;
	/** When the message was sent (ISO-8601). */
	readonly timestamp: string;
	/**
	 * What the user typed, clipped to `SESSION_TREE_TEXT_LIMIT` UTF-16 code units: a row needs a
	 * line, and the tree must fit one frame. The whole text is the message's entry, read with
	 * `session.entries`.
	 */
	readonly text: string;
	/** True when `text` is clipped; absent otherwise. */
	readonly clipped?: true;
	/** The entry before it in its Session's history: navigating just before the message ends there. */
	readonly previousEntryId: string;
}

/** One top-level Session of a family tree. */
export interface SessionTreeSession {
	readonly sessionId: SessionId;
	/** The name `session.rename` gave the Session; absent when it has none. */
	readonly name?: string;
	readonly createdAt: string;
	/** The Session and entry this one was branched from; absent for the family root. */
	readonly from?: {
		readonly sessionId: SessionId;
		readonly entryId: string;
		/**
		 * The entry id of the last of the source's own `messages` this Session inherited; absent when
		 * it inherited none, and its row continues from the source's row.
		 */
		readonly inheritedThrough?: string;
		/**
		 * How many of the source's own messages this Session inherited: those up to `inheritedThrough`,
		 * counted whether or not the tree left them out of the source's `messages`. Present with it.
		 */
		readonly inheritedCount?: number;
	};
	/**
	 * The user's messages after the fork point, oldest first: the newest ones `session.tree` kept
	 * within `SESSION_TREE_MESSAGE_BYTES`, shared by every Session of the tree.
	 */
	readonly messages: readonly SessionTreeMessage[];
	/** How many of its own messages, older than `messages`, the tree leaves out; absent when none. */
	readonly earlier?: number;
	/**
	 * The text of the first of its own messages that has words, clipped like `messages[].text` and
	 * kept whether or not `messages` still lists that message; absent when none of them has words. A
	 * Session without a `name` is titled by it.
	 */
	readonly firstText?: string;
}

/**
 * The result of `session.tree`: a family's top-level Sessions, never executor children. Each
 * Session is listed after the one it was branched from, oldest first among siblings. When the
 * Session cap cut the requested Session's ancestors short, the first listed Session stands in for
 * the root and its `from` names a Session not listed.
 */
export interface SessionTree {
	readonly rootSessionId: SessionId;
	/** The Session the family's host runs; it may be among those left out. */
	readonly activeSessionId: SessionId;
	readonly sessions: readonly SessionTreeSession[];
	/** How many of the family's Sessions `sessions` leaves out. */
	readonly omitted: number;
}

/** The most code units of a message's text `session.tree` carries. */
export const SESSION_TREE_TEXT_LIMIT = 1000;

/**
 * The most bytes of JSON the `messages` of a whole `session.tree` take together. The rest of the
 * result is bounded by other limits: at most `SESSION_TREE_LIMIT` Sessions, each with its name, its
 * `firstText` (at most `SESSION_TREE_TEXT_LIMIT` code units) and its `from`. A frame holds 8 MiB,
 * and the result is one frame: an eighth of it for messages keeps the whole result far from the
 * limit while holding thousands of ordinary messages, more than any view lists.
 */
export const SESSION_TREE_MESSAGE_BYTES = 1024 * 1024;

/** The most Sessions `session.tree` lists. */
export const SESSION_TREE_LIMIT = 100;

/** Work a navigation would stop because the destination does not hold its start. */
export interface CutOffJob {
	/** `turn`: the foreground turn. `call`: a background call, service, nested call or agent call. */
	readonly kind: "turn" | "call";
	/** The turn id or call id. */
	readonly id: string;
	/** What to show the user for the job. */
	readonly label: string;
}

/**
 * `session.navigate` activates `entryId` of the family's top-level Session `sessionId`, or that
 * Session as it is when `entryId` is absent. `revision` confirms the `confirm` result that carried
 * it.
 */
export interface SessionNavigateInput {
	readonly sessionId: SessionId;
	readonly entryId?: string;
	readonly revision?: string;
}

/**
 * `activated` names the family's active Session now, which the client attaches. `confirm`
 * changed nothing: it lists the jobs the navigation would stop, and sending the request again with
 * `revision` stops them. A destination without `entryId` is the Session as it is.
 */
export type SessionNavigateResult =
	| { readonly type: "activated"; readonly sessionId: SessionId }
	| {
			readonly type: "confirm";
			readonly destination: { readonly sessionId: SessionId; readonly entryId?: string };
			readonly jobs: readonly CutOffJob[];
			readonly revision: string;
	  };
