import { type Machine, machine, next, type Watch } from "@repo/fold";

// The client's lifecycles as declared machines: a watch's feed of one Session's events, a catalog's
// feed of the Sessions a query matches, and the link the reconnecting client keeps. Each is held in a `MachineCell`, which moves only along its
// table, so a late event (a stream error after `close()`) leaves a final state as it is.

/**
 * A watch's feed: `replaying` what was recorded since its cursor, `live` from `caught-up`, `lost`
 * when its stream broke and it waits to resume after its cursor, `failed` on an error a retry
 * cannot cure, `closed` once its reader closed it.
 */
export const feedMachine = machine<FeedState["state"], FeedEvent>("feed", {
	replaying: { "caught-up": "live", lose: "lost", fail: "failed", close: "closed" },
	live: { lag: "replaying", lose: "lost", fail: "failed", close: "closed" },
	lost: { resume: "replaying", fail: "failed", close: "closed" },
	failed: {},
	closed: {},
});

export type FeedState =
	| { readonly state: "replaying" }
	| { readonly state: "live" }
	/** `reason`: why the stream broke. */
	| { readonly state: "lost"; readonly reason: string }
	| { readonly state: "failed"; readonly error: Error }
	| { readonly state: "closed" };

export type FeedEvent = "caught-up" | "lag" | "lose" | "resume" | "fail" | "close";

/**
 * A catalog's feed of the Sessions a query matches: `listing` every page after a `reset` (or before
 * the first), `live` once the listing is adopted and changes apply as they come, `lost` when the
 * change feed broke, `failed` on an error a retry cannot cure, `closed` once its last watch closed.
 * A lost catalog resumes `live` after its cursor, or `listing` when it lost the feed mid-listing.
 */
export const catalogMachine = machine<CatalogState["state"], CatalogEvent>("catalog", {
	listing: { listed: "live", lose: "lost", fail: "failed", close: "closed" },
	live: {
		changed: "live",
		reset: "listing",
		page: "paging",
		refill: "refilling",
		lose: "lost",
		fail: "failed",
		close: "closed",
	},
	paging: { loaded: "live", reset: "listing", lose: "lost", fail: "failed", close: "closed" },
	refilling: { loaded: "live", reset: "listing", lose: "lost", fail: "failed", close: "closed" },
	lost: { resume: "live", relist: "listing", fail: "failed", close: "closed" },
	failed: {},
	closed: {},
});

export type CatalogState =
	| { readonly state: "listing" }
	| { readonly state: "live"; readonly more?: boolean }
	| { readonly state: "paging" | "refilling"; readonly more: boolean }
	/** `reason`: why the change feed broke. */
	| { readonly state: "lost"; readonly reason: string }
	| { readonly state: "failed"; readonly error: Error }
	| { readonly state: "closed" };

export type CatalogEvent =
	| "changed"
	| "listed"
	| "loaded"
	| "page"
	| "refill"
	| "reset"
	| "lose"
	| "resume"
	| "relist"
	| "fail"
	| "close";

/**
 * The reconnecting client's link: `connecting` while an attempt is on its way, `open` with a
 * connected client, `waiting` out the delay after a transient failure, `failed` on a permanent
 * refusal, `closed` once its owner closed it. A lost open link connects again at once.
 */
export const linkMachine = machine<LinkState["state"], LinkEvent>("link", {
	connecting: { open: "open", wait: "waiting", fail: "failed", close: "closed" },
	open: { lose: "connecting", close: "closed" },
	waiting: { retry: "connecting", close: "closed" },
	failed: {},
	closed: {},
});

/** The attempts that failed in a row since the link was last open, and the latest one's message. */
export interface LinkFailure {
	readonly attempts: number;
	readonly message: string;
}

export type LinkState =
	/** `failure`: the attempts before this one, when it is a retry. */
	| { readonly state: "connecting"; readonly failure?: LinkFailure }
	| { readonly state: "open" }
	| { readonly state: "waiting"; readonly failure: LinkFailure; readonly delayMs: number }
	| { readonly state: "failed"; readonly failure: LinkFailure; readonly error: Error }
	| { readonly state: "closed" };

export type LinkEvent = "open" | "lose" | "wait" | "retry" | "fail" | "close";

/** A machine's current state as a `Watch`: the same object until a move, listeners told after. */
export class MachineCell<S extends { readonly state: string }, E extends string>
	implements Watch<S>
{
	readonly #machine: Machine<S["state"], E>;
	readonly #listeners = new Set<() => void>();
	#current: S;

	constructor(declared: Machine<S["state"], E>, initial: S) {
		this.#machine = declared;
		this.#current = initial;
	}

	get view(): S {
		return this.#current;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * Moves to `to` when the table allows `event` here; returns whether it moved. `to` must be the
	 * state the table names: anything else is a defect in the owner, so it throws.
	 */
	move(event: E, to: S): boolean {
		const target = next(this.#machine, this.#current.state, event);
		if (target === undefined) return false;
		if (target !== to.state)
			throw new Error(`${this.#machine.name}: ${event} moves to ${target}, not ${to.state}.`);
		this.#current = to;
		for (const listener of [...this.#listeners]) listener();
		return true;
	}
}
