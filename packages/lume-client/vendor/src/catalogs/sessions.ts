import type { AppEventEnvelope, SessionDescriptor, UnknownAppEvent } from "@repo/protocol";
import { isKnownAppEvent } from "@repo/protocol";

/** Bound for retained unknown app events; oldest are dropped first. */
export const UNKNOWN_APP_EVENT_LIMIT = 32;

/**
 * Pure app catalog state: descriptors keyed by sessionId plus stream recovery
 * state exposed as data. No transport, no timers.
 */
export interface CatalogState {
	readonly sessions: ReadonlyMap<string, SessionDescriptor>;
	/** Bounded tail of future-vocabulary events, retained as tagged unknowns. */
	readonly unknownEvents: readonly UnknownAppEvent[];
	readonly status: "live" | "recovering" | "closed";
	/** Whether an initial historical page has arrived; independent of stream readiness. */
	readonly historyLoaded: boolean;
	readonly view: "flat" | "family";
	readonly nextCursor?: string;
	readonly childPages: ReadonlyMap<
		string,
		{
			readonly nextCursor?: string;
			readonly status: "unloaded" | "loading" | "partial" | "complete" | "error";
		}
	>;
	readonly unresolvedParentIds: ReadonlySet<string>;
}

/** An empty index in `view`, recovering until its first snapshot arrives. */
export function initialCatalog(view: "flat" | "family" = "flat"): CatalogState {
	return {
		sessions: new Map(),
		unknownEvents: [],
		status: "recovering",
		historyLoaded: false,
		view,
		childPages: new Map(),
		unresolvedParentIds: new Set(),
	};
}

/** Replace the index from a fresh subscription snapshot (initial or recovery). */
export function applyCatalogSnapshot(
	items: readonly SessionDescriptor[],
	previous?: CatalogState,
	view: "flat" | "family" = previous?.view ?? "flat",
	nextCursor?: string,
): CatalogState {
	const sessions = new Map<string, SessionDescriptor>();
	for (const descriptor of items) sessions.set(descriptor.sessionId, descriptor);

	const unresolvedParentIds = catalogUnresolvedParents(sessions);

	return {
		sessions,
		unknownEvents: previous?.unknownEvents ?? [],
		status: "live",
		historyLoaded: true,
		view,
		...(nextCursor === undefined ? {} : { nextCursor }),
		childPages: previous?.childPages ?? new Map(),
		unresolvedParentIds,
	};
}

/**
 * Fold one App event into the index, keeping `unresolvedParentIds` current. Events outside the
 * known vocabulary are kept in a bounded tail instead.
 */
export function applyCatalogEvent(state: CatalogState, envelope: AppEventEnvelope): CatalogState {
	const event = envelope.event;
	if (!isKnownAppEvent(event)) {
		// retain future-vocabulary events as a bounded tagged tail
		const unknownEvents = [...state.unknownEvents, event].slice(-UNKNOWN_APP_EVENT_LIMIT);
		return { ...state, unknownEvents };
	}

	if (event.type !== "session_created" && event.type !== "session_updated") return state;

	const sessions = new Map(state.sessions);
	sessions.set(event.session.sessionId, event.session);

	const unresolvedParentIds = updateUnresolvedParents(state, sessions, event.session);

	return { ...state, sessions, unresolvedParentIds };
}

interface ParentIndex {
	readonly byParent: ReadonlyMap<string, ReadonlySet<string>>;
	readonly unresolved: ReadonlySet<string>;
}

// Derived indexes follow immutable map identities, so retaining an old snapshot or applying a
// reducer to it again is safe. Weak keys release the index with the catalog, not with the module.
const missingParents = new WeakMap<ReadonlyMap<string, SessionDescriptor>, ParentIndex>();

/** Unresolved membership for an immutable catalog map; seeds the reverse index on first use. */
export function catalogUnresolvedParents(
	sessions: ReadonlyMap<string, SessionDescriptor>,
): ReadonlySet<string> {
	return parentIndex(sessions).unresolved;
}

function parentIndex(sessions: ReadonlyMap<string, SessionDescriptor>): ParentIndex {
	const cached = missingParents.get(sessions);
	if (cached !== undefined) return cached;

	const byParent = new Map<string, Set<string>>();
	const unresolved = new Set<string>();
	for (const descriptor of sessions.values()) {
		const parent = descriptor.parent?.sessionId;
		if (parent === undefined || sessions.has(parent)) continue;
		const children = byParent.get(parent) ?? new Set<string>();
		children.add(descriptor.sessionId);
		byParent.set(parent, children);
		unresolved.add(descriptor.sessionId);
	}

	const index = { byParent, unresolved };
	missingParents.set(sessions, index);
	return index;
}

/** Only a changed parent link or a newly present parent can change unresolved membership. */
function updateUnresolvedParents(
	state: CatalogState,
	sessions: ReadonlyMap<string, SessionDescriptor>,
	descriptor: SessionDescriptor,
): ReadonlySet<string> {
	// Public reducer callers can supply their own CatalogState; seed its derived index once.
	const previousIndex = parentIndex(state.sessions);
	const id = descriptor.sessionId;
	const oldParent = state.sessions.get(id)?.parent?.sessionId;
	const newParent = descriptor.parent?.sessionId;
	const oldMissing =
		oldParent !== undefined && !state.sessions.has(oldParent) ? oldParent : undefined;
	const newMissing = newParent !== undefined && !sessions.has(newParent) ? newParent : undefined;
	const resolved = previousIndex.byParent.get(id);
	if (oldMissing === newMissing && resolved === undefined) {
		missingParents.set(sessions, previousIndex);
		return state.unresolvedParentIds;
	}

	const byParent = new Map(previousIndex.byParent);
	const unresolved = new Set(state.unresolvedParentIds);
	if (oldMissing !== newMissing) {
		if (oldMissing !== undefined) {
			const children = new Set(byParent.get(oldMissing));
			children.delete(id);
			if (children.size === 0) byParent.delete(oldMissing);
			else byParent.set(oldMissing, children);
		}
		if (newMissing === undefined) unresolved.delete(id);
		else {
			const children = new Set(byParent.get(newMissing));
			children.add(id);
			byParent.set(newMissing, children);
			unresolved.add(id);
		}
	}
	if (resolved !== undefined) {
		for (const child of resolved) unresolved.delete(child);
		byParent.delete(id);
	}
	missingParents.set(sessions, { byParent, unresolved });
	return unresolved;
}

/** Mark the index recovering, keeping the Sessions it already shows. */
export function catalogRecovering(state: CatalogState): CatalogState {
	return state.status === "recovering" ? state : { ...state, status: "recovering" };
}

/** Mark the index closed, keeping the last Sessions it showed. */
export function catalogClosed(state: CatalogState): CatalogState {
	return { ...state, status: "closed" };
}
