import type { Json } from "@repo/data";
import type {
	EnvironmentClient,
	ExtensionsReloadClient,
	RenameClient,
	SelectionClient,
	SettingsClient,
	SettingsKeyPath,
} from "@repo/session-model";
// What a principal may learn: whether it reaches a Session, and the lists, pages and changes it
// may see, each Session checked through the backend's `sessions.info` without opening it.
import {
	type Client,
	compareRows,
	cursorAfter,
	type HostDataClient,
	parseWaitId,
	type RoleCatalogueClient,
	type Scope,
	SESSION_LIST_MAX_LIMIT,
	type Session,
	type SessionChange,
	type SessionInfo,
	type SessionOrder,
	type SessionPage,
	type SessionQuery,
	type Submission,
} from "@repo/session-model";
import { RemoteError } from "../frames";
import { untilAborted } from "./abort";
import type { AccountsBackend } from "./accounts";
import type { Dispatched } from "./dispatch";

/** Who sent a connection's frames: what they may do, and which Sessions they reach. */
export interface Principal {
	readonly scopes: readonly Scope[];
	/** The Sessions this principal may reach; children of a reachable Session are reachable. */
	readonly sessions: "all" | readonly string[];
}

type ObservedSession = Pick<
	Session<Json, unknown>,
	| "id"
	| "info"
	| "events"
	| "watch"
	| "page"
	| "inbox"
	| "waits"
	| "children"
	| "history"
	| "running"
	| "calls"
	| "close"
> & { submission(key: string): Pick<Submission<unknown>, "accepted" | "result" | "events"> };

/**
 * What the dispatch drives: a `Client` (a host's own, in the server) without `close`, since the
 * dispatch never closes it. Its `sessions.info` is the reach check's record lookup.
 */
export type Backend = Omit<Client, "close" | "sessions"> &
	Partial<HostDataClient & RoleCatalogueClient & SettingsClient> & {
		readonly accounts?: AccountsBackend;
		/** A host also chooses for, renames and takes the environment of a Session; a bare kernel does not. */
		readonly sessions: Client["sessions"] & {
			observe(id: string): Promise<ObservedSession>;
		} & Partial<
				SelectionClient["sessions"] & RenameClient["sessions"] & EnvironmentClient["sessions"]
			>;
		/** A host also reloads its extensions; a bare kernel has none. */
		readonly extensions: Client["extensions"] & Partial<ExtensionsReloadClient["extensions"]>;
		/** An authoritative secret address check, before validation reads a settings write value. */
		isSecretSetting?(owner: string, path: SettingsKeyPath): boolean;
		/** Classify by operation and address only; arguments have not been validated. Never read or log a value here. */
		requiresProtection?(request: Dispatched): boolean;
	};

/** What a reach check reads with: the backend, the principal, and the request's signal. */
export interface Reader {
	readonly backend: Backend;
	readonly principal: Principal;
	readonly signal: AbortSignal;
}

/**
 * Whether `error` says a Session was deleted: the kernel's `SessionDeletedError`, known by its
 * name since the wire cannot load the kernel, or a backend's `RemoteError` `deleted`.
 */
export function deletedBy(error: unknown): boolean {
	return error instanceof RemoteError
		? error.code === "deleted"
		: error instanceof Error && error.name === "SessionDeletedError";
}

/**
 * `session`'s record as `principal` may learn it. A deleted Session rejects with the backend's
 * error to a principal that reaches every Session or lists it; a deleted Session keeps no parent,
 * so to any other it is `hidden`, refused like one outside its reach.
 */
export async function recordFor(
	backend: Backend,
	principal: Principal,
	session: string,
	signal: AbortSignal,
): Promise<SessionInfo | undefined | "hidden"> {
	try {
		return await untilAborted(backend.sessions.info(session), signal);
	} catch (error) {
		const told = principal.sessions === "all" || principal.sessions.includes(session);
		if (deletedBy(error) && !told) return "hidden";
		throw error;
	}
}

/**
 * Whether `principal` reaches `session`: it exists and it, or an ancestor, is listed. An absent
 * Session reaches nothing, so it is refused exactly like one outside the principal's reach, and a
 * deleted one answers as `recordFor` says. Each lookup stops being awaited once `signal` aborts.
 */
export async function reaches(
	backend: Backend,
	principal: Principal,
	session: string,
	signal: AbortSignal,
): Promise<boolean> {
	const found = await recordFor(backend, principal, session, signal);
	if (found === undefined || found === "hidden") return false;
	return reachesRow(backend, principal, found, signal);
}

/**
 * Whether `principal` reaches the Session of `row`, a record already read: it or an ancestor is
 * listed. Each ancestor is read as `recordFor` reads it, so one deleted meanwhile breaks the chain
 * instead of telling its deletion to a principal that does not list it.
 */
export async function reachesRow(
	backend: Backend,
	principal: Principal,
	row: SessionInfo,
	signal: AbortSignal,
): Promise<boolean> {
	if (principal.sessions === "all") return true;
	let found: SessionInfo | undefined | "hidden" = row;
	while (found !== undefined && found !== "hidden") {
		if (principal.sessions.includes(found.id)) return true;
		if (found.parent === undefined) return false;
		found = await recordFor(backend, principal, found.parent, signal);
	}
	return false;
}

/**
 * Whether `principal` may complete `wait`: the wait id names its Session, which decides, on every
 * path that completes one, since a handle completes any wait its kernel holds. An id that names no
 * Session answers like an unreachable one.
 */
export async function reachesWait(reach: (session: string) => Promise<boolean>, wait: string) {
	const owner = parseWaitId(wait)?.session;
	return owner !== undefined && (await reach(owner));
}

/** The items of `list` whose Session `principal` reaches; one deleted since it was listed is left out. */
export async function reachable<T>(list: readonly T[], reach: (item: T) => Promise<boolean>) {
	const visible: T[] = [];
	for (const item of list) {
		const reached = await reach(item).catch((error: unknown) => {
			if (deletedBy(error)) return false;
			throw error;
		});
		if (reached) visible.push(item);
	}
	return visible;
}

/**
 * A page of `query`, which names neither `parent` nor `root`, for a principal confined to some
 * Sessions. The store is never scanned. A list by `workspace` or `checkout` reads the backend's
 * own list of it, keeping the rows the principal reaches: a host keys only roots and forks, so it
 * costs that key's Sessions, never a family's children. Any other list reads each family the
 * principal reaches by its `root` and merges the families in the query's order, costing those
 * families. Each row is read once more before it is kept, so one deleted while the page was read
 * is left out and the page refilled. Its `cursor`, where the last Session given stands
 * (`cursorAfter`), is set only when a reachable Session follows.
 */
export async function reachablePage(
	query: SessionQuery & { readonly limit: number },
	reader: Reader,
): Promise<SessionPage> {
	const { limit, order = "id" } = query;
	const shown: SessionInfo[] = [];
	const rows =
		query.workspace !== undefined || query.checkout !== undefined
			? keyedRows(query, reader)
			: merged(
					[...(await reachedFamilies(reader))].map((root) => familyRows(query, root, reader)),
					order,
				);
	for await (const row of rows) {
		if (await present(row.id, reader)) shown.push(row);
		if (shown.length > limit) break;
	}
	const items = shown.slice(0, limit);
	const last = items.at(-1);
	return shown.length > limit && last !== undefined
		? { items, cursor: cursorAfter(last, order) }
		: { items };
}

/** The roots of the families holding a Session the principal lists. */
async function reachedFamilies({ backend, principal, signal }: Reader): Promise<Set<string>> {
	const roots = new Set<string>();
	for (const id of principal.sessions === "all" ? [] : principal.sessions) {
		const found = await recordFor(backend, principal, id, signal).catch((error: unknown) => {
			if (deletedBy(error)) return undefined;
			throw error;
		});
		if (found !== undefined && found !== "hidden") roots.add(found.root);
	}
	return roots;
}

/** The rows of `query`, a list by workspace or checkout, that the principal reaches, in its order. */
async function* keyedRows(
	query: SessionQuery & { readonly limit: number },
	{ backend, principal, signal }: Reader,
): AsyncGenerator<SessionInfo> {
	let cursor = query.cursor;
	for (;;) {
		const page = await untilAborted(
			backend.sessions.list({
				...query,
				limit: Math.min(query.limit + 1, SESSION_LIST_MAX_LIMIT),
				...(cursor === undefined ? {} : { cursor }),
			}),
			signal,
		);
		yield* await reachable(page.items, (row) => reachesRow(backend, principal, row, signal));
		if (page.cursor === undefined) return;
		cursor = page.cursor;
	}
}

/** The rows of `root`'s family matching `query` that the principal reaches, in its order. */
async function* familyRows(
	query: SessionQuery & { readonly limit: number },
	root: string,
	{ backend, principal, signal }: Reader,
): AsyncGenerator<SessionInfo> {
	// A listed root reaches its whole family, so its rows need no walk up their parents.
	const whole = principal.sessions === "all" || principal.sessions.includes(root);
	let cursor = query.cursor;
	for (;;) {
		const page = await untilAborted(
			backend.sessions.list({
				...(query.status === undefined ? {} : { status: query.status }),
				...(query.order === undefined ? {} : { order: query.order }),
				root,
				limit: Math.min(query.limit + 1, SESSION_LIST_MAX_LIMIT),
				...(cursor === undefined ? {} : { cursor }),
			}),
			signal,
		);
		yield* whole
			? page.items
			: await reachable(page.items, (row) => reachesRow(backend, principal, row, signal));
		if (page.cursor === undefined) return;
		cursor = page.cursor;
	}
}

/** `streams`, each in `order`, as one stream in `order`; leaving it leaves every stream. */
async function* merged(
	streams: readonly AsyncGenerator<SessionInfo>[],
	order: SessionOrder,
): AsyncGenerator<SessionInfo> {
	const heads: { readonly stream: AsyncGenerator<SessionInfo>; row: SessionInfo }[] = [];
	try {
		for (const stream of streams) {
			const next = await stream.next();
			if (next.done !== true) heads.push({ stream, row: next.value });
		}
		for (;;) {
			const first = heads.reduce<(typeof heads)[number] | undefined>(
				(best, head) =>
					best === undefined || compareRows(head.row, best.row, order) < 0 ? head : best,
				undefined,
			);
			if (first === undefined) return;
			yield first.row;
			const next = await first.stream.next();
			if (next.done === true) heads.splice(heads.indexOf(first), 1);
			else first.row = next.value;
		}
	} finally {
		await Promise.all(streams.map((stream) => stream.return(undefined)));
	}
}

/** Whether `session` still exists: read again, since a list's row may be gone by now. */
async function present(session: string, { backend, signal }: Reader): Promise<boolean> {
	try {
		return (await untilAborted(backend.sessions.info(session), signal)) !== undefined;
	} catch (error) {
		if (deletedBy(error)) return false;
		throw error;
	}
}

/**
 * `change` as `principal` may see it: a reset as it is, an item with only the Sessions it reaches,
 * `undefined` for an item that names none of them, so nothing of another's Session is sent.
 */
export async function shownChange(
	change: SessionChange,
	{ backend, principal, signal }: Reader,
): Promise<SessionChange | undefined> {
	if ("reset" in change || principal.sessions === "all") return change;
	const sessions = await reachable(change.sessions, (row) =>
		reachesRow(backend, principal, row, signal),
	);
	return sessions.length === 0 ? undefined : { cursor: change.cursor, sessions };
}
