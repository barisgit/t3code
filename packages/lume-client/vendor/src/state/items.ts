import type { ItemChangeResult, ItemPage, ListedItem, ObservedItemOutcome } from "@repo/protocol";
import {
	type Applied,
	ITEM_OUTCOME_LIMIT,
	type SessionEventOf,
	type SessionViewState,
} from "./contracts";

/** Replace the canonical tree set, excluding own closures observed before this listing landed. */
export function applyItemTreeListed(
	state: SessionViewState,
	page: ItemPage,
	startedWith: readonly ListedItem[] = state.items,
): Applied {
	// Own events are ordered evidence. A response read before one must not overwrite it.
	const changed = state.items.filter(
		(item) => item.sessionId === state.descriptor?.sessionId && !startedWith.includes(item),
	);
	const listed = page.items.map(
		(item) =>
			changed.find((held) => held.sessionId === item.sessionId && held.id === item.id) ?? item,
	);
	const added = changed.filter(
		(item) => !listed.some((held) => held.sessionId === item.sessionId && held.id === item.id),
	);
	const items = [...listed, ...added].filter(
		(item) =>
			item.sessionId !== state.descriptor?.sessionId ||
			!state.itemOutcomes.some((outcome) => outcome.itemId === item.id),
	);
	const { itemError: _error, itemNextCursor: _cursor, ...rest } = state;
	return {
		state: {
			...rest,
			items,
			itemTotal: Math.max(
				items.length,
				(page.total ?? page.items.length) + items.length - listed.length,
			),
			itemPartial: page.partial === true || page.complete === false || added.length > 0,
			...(page.nextCursor === undefined ? {} : { itemNextCursor: page.nextCursor }),
		},
		changed: ["items"],
	};
}

/** Failed reads retain the readable rows and mark their count as approximate. */
export function applyItemTreeFailed(state: SessionViewState, message: string): Applied {
	if (state.itemError === message && state.itemPartial) return { state, changed: [] };
	return { state: { ...state, itemError: message, itemPartial: true }, changed: ["items"] };
}

/** A terminal operation reply retires its target even without an observation from that Session. */
export function applyItemResult(
	state: SessionViewState,
	sessionId: string,
	itemId: string,
	result: ItemChangeResult,
): Applied {
	let outcome: ObservedItemOutcome | undefined;
	if (result.result === "already_closed") outcome = result.outcome;
	else if (result.result === "recorded" && result.standing.status === "closed")
		outcome = result.standing.outcome;
	if (outcome === undefined) return { state, changed: [] };
	if (state.descriptor?.sessionId === sessionId)
		return applyItemClosed(state, { type: "item_closed", outcome });
	const items = state.items.filter((item) => item.sessionId !== sessionId || item.id !== itemId);
	return {
		state: {
			...state,
			items,
			itemTotal: Math.max(0, state.itemTotal - (state.items.length - items.length)),
		},
		changed: ["items"],
	};
}

/** Fold own item events into the same tree set used by listings and all client surfaces. */
export function applyItemEvent(
	state: SessionViewState,
	event: SessionEventOf<"item_opened" | "item_changed" | "item_closed">,
): Applied {
	if (event.type === "item_opened") return applyItemOpened(state, event);
	return event.type === "item_changed"
		? applyItemChanged(state, event)
		: applyItemClosed(state, event);
}

/** Add the attached Session's item, or replace its existing copy without counting it twice. */
export function applyItemOpened(
	state: SessionViewState,
	event: SessionEventOf<"item_opened">,
): Applied {
	const sessionId = state.descriptor?.sessionId ?? "";
	const listed: ListedItem = { ...event.item, sessionId };
	const own = (item: ListedItem) => item.sessionId === sessionId && item.id === event.item.id;
	const known = state.items.some(own);
	const items = known
		? state.items.map((item) => (own(item) ? listed : item))
		: [...state.items, listed];
	return {
		state: {
			...state,
			items,
			itemTotal: state.itemTotal + (known ? 0 : 1),
			// The total may already include an item on a continuation we have not read yet.
			itemPartial: state.itemPartial || (!known && state.itemNextCursor !== undefined),
		},
		changed: ["items"],
	};
}

/** Replace the attached Session's answers; a Session-local id never matches a descendant. */
export function applyItemChanged(
	state: SessionViewState,
	event: SessionEventOf<"item_changed">,
): Applied {
	const own = (item: ListedItem) =>
		item.sessionId === (state.descriptor?.sessionId ?? "") && item.id === event.itemId;
	if (!state.items.some(own)) return { state, changed: [] };
	const items = state.items.map((item) =>
		own(item)
			? {
					...item,
					answers: event.answers,
					...(event.comment === undefined ? {} : { comment: event.comment }),
				}
			: item,
	);
	return { state: { ...state, items }, changed: ["items"] };
}

/** Remove an own item and retain its terminal outcome to reject late listings. */
export function applyItemClosed(
	state: SessionViewState,
	event: SessionEventOf<"item_closed">,
): Applied {
	const { outcome } = event;
	const items = state.items.filter(
		(item) => item.sessionId !== (state.descriptor?.sessionId ?? "") || item.id !== outcome.itemId,
	);
	const seen = state.itemOutcomes.some((held) => held.itemId === outcome.itemId);
	if (items.length === state.items.length && seen) return { state, changed: [] };
	const itemOutcomes = seen
		? state.itemOutcomes
		: [...state.itemOutcomes, outcome].slice(-ITEM_OUTCOME_LIMIT);
	return {
		state: {
			...state,
			items,
			itemTotal: Math.max(0, state.itemTotal - (state.items.length - items.length)),
			itemOutcomes,
		},
		changed: ["items"],
	};
}
