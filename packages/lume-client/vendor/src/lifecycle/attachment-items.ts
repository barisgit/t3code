import {
	ITEM_PAGE_LIMIT,
	type ItemChangeResult,
	type ItemPage,
	type ListedItem,
} from "@repo/protocol";
import type { Connection } from "../connection/connection";
import type { Applied, SessionViewState } from "../state/contracts";
import { applyItemResult, applyItemTreeFailed, applyItemTreeListed } from "../state/items";

/** What the canonical tree listing needs of its attachment. */
export interface ItemTreePort {
	readonly connection: Connection;
	readonly sessionId: () => string;
	readonly state: () => SessionViewState;
	readonly apply: (applied: Applied) => void;
	readonly detached: () => boolean;
	/** Transcript previews must not activate a Session to read its items. */
	readonly preview: boolean;
}

/** One tree set for every surface, refreshed off the event loop and paged in bounded requests. */
export class AttachmentItems {
	readonly #port: ItemTreePort;
	#refreshing: Promise<void> | undefined;
	readonly #loads = new Set<Promise<void>>();
	#stale = false;
	#listing = 0;

	constructor(port: ItemTreePort) {
		this.#port = port;
	}

	/** Terminal replies supersede listings begun before the operation committed. */
	changed(sessionId: string, itemId: string, result: ItemChangeResult): void {
		if (
			result.result !== "already_closed" &&
			!(result.result === "recorded" && result.standing.status === "closed")
		)
			return;
		this.#listing++;
		this.#port.apply(applyItemResult(this.#port.state(), sessionId, itemId, result));
		if (this.#refreshing !== undefined || this.#loads.size > 0) this.refresh();
	}

	/** Attach and recovery list the same tree as subsequent invalidations. */
	async load(): Promise<void> {
		if (this.#port.preview) return;
		const first = Promise.withResolvers<void>();
		const filling = this.#loadTree(() => first.resolve());
		this.#loads.add(filling);
		filling.then(
			() => this.#loads.delete(filling),
			(error: unknown) => {
				this.#loads.delete(filling);
				first.reject(error);
			},
		);
		await first.promise;
	}

	async #loadTree(first?: () => void): Promise<void> {
		const port = this.#port;
		const sessionId = port.sessionId();
		const listing = ++this.#listing;
		const startedWith = port.state().items;
		const current = () =>
			listing === this.#listing && port.sessionId() === sessionId && !port.detached();
		try {
			const items: ListedItem[] = [];
			let cursor: string | undefined;
			let partial = false;
			let page: ItemPage;
			do {
				page = await port.connection.requestNegotiated("items.list", (peer) => {
					if (!peer.supports("itemsTree"))
						throw new Error("The host cannot list current tree items");
					return {
						input: {
							sessionId,
							scope: "tree",
							limit: ITEM_PAGE_LIMIT,
							...(cursor === undefined ? {} : { cursor }),
						},
					};
				});
				if (!current()) return;
				items.push(...page.items);
				partial ||= page.partial === true || page.complete === false;
				cursor = page.nextCursor;
				// Publish before the next round trip so attach can offer the first question.
				port.apply(
					applyItemTreeListed(
						port.state(),
						{
							items: [...items],
							...(page.total === undefined ? {} : { total: page.total }),
							...(cursor === undefined ? {} : { nextCursor: cursor }),
							...(partial ? { partial: true } : {}),
						},
						startedWith,
					),
				);
				first?.();
			} while (cursor !== undefined);
		} catch (error) {
			if (current())
				port.apply(
					applyItemTreeFailed(port.state(), error instanceof Error ? error.message : String(error)),
				);
		} finally {
			first?.();
		}
	}

	/** Coalesce notices while retaining the latest revision beside the canonical set. */
	refresh(revision?: number): void {
		if (this.#port.preview) return;
		if (revision !== undefined)
			this.#port.apply({
				state: { ...this.#port.state(), itemRevision: revision },
				changed: ["items"],
			});
		this.#stale = true;
		this.#refreshing ??= this.#listWhileStale();
	}

	/** Detach waits for the refresh it owns. */
	async settled(): Promise<void> {
		await Promise.all([...this.#loads, this.#refreshing]);
	}

	async #listWhileStale(): Promise<void> {
		try {
			while (this.#stale && !this.#port.detached()) {
				this.#stale = false;
				await this.#loadTree();
			}
		} finally {
			this.#refreshing = undefined;
		}
	}
}
