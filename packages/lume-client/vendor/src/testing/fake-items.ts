import {
	ITEM_PAGE_LIMIT,
	type ItemChangeResult,
	type ItemPage,
	type ListedItem,
	type ObservedItem,
	type ObservedItemOutcome,
	type OperationMap,
	type OperationName,
} from "@repo/protocol";
import type { OperationHandlers } from "./operation-types";

type ItemOperation = Extract<OperationName, `items.${string}`>;

/**
 * The fake App's items. A test puts items in `open` per Session, which `items.list` pages
 * (the attach snapshot's `openItemCount` is the test's to set in `attachLiveState`), puts the
 * page a `tree` listing returns in `tree`, scripts what answering and dismissing return in
 * `changeResult`, and reads every item request in `requests`.
 * Closing items and emitting their events is the test's to script; the fake decides nothing, as
 * the real host's rules are tested in app-core.
 */
export class FakeItems {
	/** Open items by Session id, oldest first. */
	readonly open = new Map<string, ObservedItem[]>();
	/** Closed items by Session id, which `items.get` answers with their outcome. */
	readonly closed = new Map<string, ObservedItemOutcome[]>();
	/**
	 * The page `items.list` returns for `scope: "tree"` by Session id. When a test sets none, the
	 * Session has no descendants with items: the page is its own open items.
	 */
	readonly tree = new Map<string, ItemPage>();
	/** What `items.answer` and `items.dismiss` return. */
	changeResult: ItemChangeResult = { result: "not_found" };
	/** Every item request, in arrival order. */
	readonly requests: {
		readonly [TOp in ItemOperation]: {
			readonly op: TOp;
			readonly input: OperationMap[TOp]["input"];
		};
	}[ItemOperation][] = [];

	handlers(): Pick<OperationHandlers, ItemOperation> {
		return {
			"items.list": (input) => {
				this.requests.push({ op: "items.list", input });
				const all = this.open.get(input.sessionId) ?? [];
				const first = (from: readonly ObservedItem[]) =>
					from
						.slice(0, input.limit ?? ITEM_PAGE_LIMIT)
						.map((item): ListedItem => ({ ...item, sessionId: input.sessionId }));
				if (input.scope === "tree") {
					const full = this.tree.get(input.sessionId) ?? {
						items: all.map((item) => ({ ...item, sessionId: input.sessionId })),
						total: all.length,
					};
					const offset = input.cursor === undefined ? 0 : Number(input.cursor);
					const items = full.items.slice(offset, offset + (input.limit ?? ITEM_PAGE_LIMIT));
					const next = offset + items.length;
					return {
						result: {
							...full,
							items,
							...(next < full.items.length ? { nextCursor: String(next) } : {}),
						},
					};
				}
				const after = input.cursor === undefined ? -1 : all.findIndex((i) => i.id === input.cursor);
				const rest = all.slice(after + 1);
				const items = first(rest);
				const last = items.at(-1);
				const page: ItemPage = {
					items,
					...(last !== undefined && rest.length > items.length ? { nextCursor: last.id } : {}),
				};
				return { result: page };
			},
			"items.get": (input) => {
				this.requests.push({ op: "items.get", input });
				const item = this.open.get(input.sessionId)?.find((held) => held.id === input.itemId);
				if (item !== undefined)
					return { result: { result: "found", standing: { status: "open", item } } };
				const outcome = this.closed
					.get(input.sessionId)
					?.find((held) => held.itemId === input.itemId);
				return {
					result:
						outcome === undefined
							? { result: "not_found" }
							: { result: "found", standing: { status: "closed", outcome } },
				};
			},
			"items.answer": (input) => {
				this.requests.push({ op: "items.answer", input });
				return { result: this.changeResult };
			},
			"items.dismiss": (input) => {
				this.requests.push({ op: "items.dismiss", input });
				return { result: this.changeResult };
			},
		};
	}
}
