import type { OperationMap, SessionDescriptor, SessionEntry, SessionPage } from "@repo/protocol";
import type { AssetResolver } from "../assets/reader";

/** Live session descriptors keyed by Session ID, as the fake app holds them. */
export type SessionTable = ReadonlyMap<string, SessionDescriptor>;

/** A fresh descriptor of a Session in the family of `familyRootSessionId`, whose latest committed entry is `entryId`. */
export function sessionDescriptor(
	sessionId: string,
	familyRootSessionId: string,
	parent?: SessionDescriptor["parent"],
	entryId = `${sessionId}-e1`,
): SessionDescriptor {
	return {
		sessionId,
		familyRootSessionId,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		latestCommitted: { sessionId, entryId },
		...(parent === undefined ? {} : { parent }),
	};
}

/** The family root of a Session about to be created under `parent`: itself when it has none. */
export function familyRootOf(
	sessions: SessionTable,
	sessionId: string,
	parent?: SessionDescriptor["parent"],
): string {
	return parent === undefined
		? sessionId
		: (sessions.get(parent.sessionId)?.familyRootSessionId ?? parent.sessionId);
}

/** A user-message entry named `entryId` after `previous`, unless `body` gives another entry. */
export function testEntry(
	entryId: string,
	previous: SessionEntry | undefined,
	body?: Record<string, unknown>,
): SessionEntry {
	return {
		id: entryId,
		parentId: previous?.id ?? null,
		timestamp: "2026-01-01T00:00:00.000Z",
		v: 1,
		...(body ?? {
			kind: "message",
			message: { role: "user", content: [{ type: "text", text: entryId }] },
		}),
	} as SessionEntry;
}

/**
 * The first app.subscribe page: every session, or only roots, in insertion order. Like the App,
 * no page lists an executor-origin child; `loadedExecutorSessions` returns them for the snapshot.
 */
export function subscribePage(
	sessions: SessionTable,
	sessionScope: "flat" | "roots",
	limit: number | undefined,
): SessionPage {
	const candidates = [...sessions.values()].filter(
		(session) =>
			session.origin !== "executor" && (sessionScope === "flat" || session.parent === undefined),
	);
	const pageSize = limit ?? candidates.length;
	return {
		items: candidates.slice(0, pageSize),
		...(candidates.length > pageSize ? { nextCursor: `page:${pageSize}` } : {}),
	};
}

/** The executor-origin children the fake holds, which a snapshot reports beside its page. */
export function loadedExecutorSessions(sessions: SessionTable): readonly SessionDescriptor[] {
	return [...sessions.values()].filter((session) => session.origin === "executor");
}

/** A session.list or app.catalogPage page, executor-origin children left out; cursors are `page:<offset>` strings this fake issued. */
export function listPage(
	sessions: SessionTable,
	input: OperationMap["session.list"]["input"],
): SessionPage {
	const scope = input.scope ?? { kind: "flat" as const };
	const candidates = [...sessions.values()].filter(
		(session) => session.origin !== "executor" && inListScope(session, scope),
	);
	const offset = input.cursor === undefined ? 0 : Number(input.cursor.slice(5));
	const limit = input.limit ?? candidates.length;
	return {
		items: candidates.slice(offset, offset + limit),
		...(offset + limit < candidates.length ? { nextCursor: `page:${offset + limit}` } : {}),
	};
}

/**
 * session.search by case-insensitive Session ID substring. Family mode returns one hit per family
 * (its last match as representative); flat mode can be narrowed to one family.
 */
export function searchSessions(
	sessions: SessionTable,
	input: OperationMap["session.search"]["input"],
): OperationMap["session.search"]["result"] {
	const query = input.query.toLowerCase();
	const matches = [...sessions.values()].filter((session) =>
		session.sessionId.toLowerCase().includes(query),
	);
	if (input.mode === "family") {
		const representatives = new Map<string, SessionDescriptor>();
		for (const match of matches) representatives.set(familyRoot(sessions, match).sessionId, match);
		return {
			items: [...representatives.values()].map((representative) => ({
				root: familyRoot(sessions, representative),
				representative,
			})),
		};
	}
	const familyRootSessionId = input.familyRootSessionId;
	if (familyRootSessionId === undefined) return { items: matches };
	return {
		items: matches.filter(
			(session) => familyRoot(sessions, session).sessionId === familyRootSessionId,
		),
	};
}

/**
 * Like the App's preview check: `of` itself, or an ancestor found by walking descriptor parents
 * to a root this fake holds. A parent cycle or an unknown parent anywhere on the chain fails.
 */
export function descendsFrom(sessions: SessionTable, sessionId: string, of: string): boolean {
	if (sessionId === of) return true;

	const seen = new Set([sessionId]);
	for (let id = sessionId; ; ) {
		const session = sessions.get(id);
		if (session === undefined) return false;
		const parent = session.parent?.sessionId;
		if (parent === undefined) return seen.has(of);
		if (seen.has(parent)) return false;

		seen.add(parent);
		id = parent;
	}
}

/**
 * One session.entries page without its `total`, newest first, ending at the entry named by `through`;
 * the cursor is the exclusive end index toward older entries. The caller reads `total` when it
 * responds, which may be later. Entries in `hidden` are dropped after paging, as a host does that
 * serves only some of its entries: a page of only those is empty yet keeps its cursor. An entry in
 * `oversized` does not fit a page with others: the page ends above it, and the page that ends at
 * it is its descriptor, whose content {@link entryAssetResolver} serves.
 */
export function entriesPage(
	log: readonly SessionEntry[],
	input: OperationMap["session.entries"]["input"],
	hidden: ReadonlySet<string> = new Set(),
	oversized: ReadonlySet<string> = new Set(),
): Omit<OperationMap["session.entries"]["result"], "total"> {
	const through = log.findIndex(({ id }) => id === input.through) + 1;
	const end = input.cursor === undefined ? through || log.length : Number(input.cursor);
	let start = Math.max(0, end - (input.limit ?? 100));
	const big = log.findLastIndex(
		(entry, index) => index >= start && index < end && oversized.has(entry.id),
	);
	if (big >= 0 && big === end - 1) {
		const entry = log[big] as SessionEntry;
		return {
			items: [],
			oversized: {
				id: entry.id,
				kind: entry.kind,
				bytes: entryBytes(entry).byteLength,
				content: `asset://entry/${input.sessionId}/${entry.id}`,
			},
			...(big > 0 ? { nextCursor: String(big) } : {}),
		};
	}
	if (big >= 0) start = big + 1;
	return {
		items: log.slice(start, end).filter((entry) => !hidden.has(entry.id)),
		...(start > 0 ? { nextCursor: String(start) } : {}),
	};
}

function entryBytes(entry: SessionEntry): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(entry));
}

/**
 * Serves `asset://entry/<sessionId>/<entryId>` ranges of the entries `entriesOf` returns for a
 * Session, as the host serves an entry's wire JSON.
 */
export function entryAssetResolver(
	entriesOf: (sessionId: string) => readonly SessionEntry[] | undefined,
): AssetResolver {
	return async ({ ref, range }) => {
		const [sessionId, entryId] = ref.startsWith("asset://entry/")
			? ref.slice("asset://entry/".length).split("/")
			: [];
		const entry = entriesOf(sessionId ?? "")?.find(({ id }) => id === entryId);
		if (entry === undefined) return { v: 1, ok: false, error: { v: 1, code: "asset_not_found" } };

		const bytes = entryBytes(entry);
		const offset = range?.offset ?? 0;
		const length = Math.min(range?.length ?? bytes.byteLength, bytes.byteLength - offset);
		return {
			v: 1,
			ok: true,
			asset: { v: 1, ref, byteLength: bytes.byteLength, mediaType: "application/json" },
			range: { offset, length },
			content: {
				encoding: "base64",
				mediaType: "application/json",
				data: Buffer.from(bytes.subarray(offset, offset + length)).toString("base64"),
			},
		};
	};
}

/**
 * Decodes a `[streamId, sequence]` cursor this fake issued, accepting what the App's event cursor
 * codec accepts: a string and a non-negative safe integer. Undefined for anything else.
 */
export function decodeCursor(cursor: string): [string, number] | undefined {
	try {
		const value: unknown = JSON.parse(cursor);
		return isEventCursor(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function isEventCursor(value: unknown): value is [string, number] {
	return (
		Array.isArray(value) &&
		value.length === 2 &&
		typeof value[0] === "string" &&
		Number.isSafeInteger(value[1]) &&
		Number(value[1]) >= 0
	);
}

function inListScope(
	session: SessionDescriptor,
	scope: NonNullable<OperationMap["session.list"]["input"]["scope"]>,
): boolean {
	if (scope.kind === "flat") return true;
	if (scope.kind === "roots") return session.parent === undefined;
	return session.parent?.sessionId === scope.parentSessionId;
}

/** Walks parents to the topmost descriptor this fake holds; an unknown parent ends the walk. */
function familyRoot(sessions: SessionTable, session: SessionDescriptor): SessionDescriptor {
	let current = session;
	while (current.parent !== undefined) {
		const parent = sessions.get(current.parent.sessionId);
		if (parent === undefined) break;
		current = parent;
	}
	return current;
}
