import {
	type AppNotice,
	type AppState,
	CLIENT_APP_STATE_KEYS,
	type ObservedAppEvent,
} from "@repo/protocol";

type MutableAppState = { -readonly [K in keyof AppState]?: AppState[K] };

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Sets or clears `key` of `target` as `from` holds it. */
function copyField<K extends keyof AppState>(
	target: MutableAppState,
	key: K,
	from: AppState | undefined,
): void {
	const value = from?.[key];
	if (value === undefined) delete target[key];
	else target[key] = value;
}

/**
 * Live app presentation state and a bounded, listener-independent transient notice hold.
 *
 * The home connection's launch describes the client, except for the fields that
 * {@link CLIENT_APP_STATE_KEYS} names, which a Session route's launch may change too. Each
 * connection's launch derives such a field when it is declared, so only a change it makes after
 * that is news: a connection that republishes the value it began with, as the home does with every
 * state it publishes, says nothing about what another connection changed. The change that arrived
 * last stands, which is the newest save, as each is derived from the saved settings.
 */
export class AppUpdates {
	#state: AppState | undefined;
	/** What the home connection's launch published last. */
	#home: AppState | undefined;
	/**
	 * What each Session route's launch published last, by family root, under the connection that
	 * claimed the root: only the owner publishes or drops, so a retired connection's late events
	 * and cleanup never touch its replacement's state.
	 */
	readonly #routes = new Map<string, { readonly owner: object; state?: AppState | undefined }>();
	readonly #stateListeners = new Set<(state: AppState | undefined) => void>();
	readonly #noticeListeners = new Set<(notice: AppNotice) => void>();
	readonly #held: AppNotice[] = [];

	get state(): AppState | undefined {
		return this.#state;
	}

	/** Snapshots replace even an absent state, so reset cannot retain stale host defaults. */
	seed(state: AppState | undefined): void {
		this.#home = state;
		this.#publish(state);
	}

	/** The state the route of the family rooted at `familyRoot` published last. */
	route(familyRoot: string): AppState | undefined {
		return this.#routes.get(familyRoot)?.state;
	}

	/** Makes `owner`, a route's new connection, the only one whose state `familyRoot` shows. */
	claimRoute(familyRoot: string, owner: object): void {
		this.#routes.set(familyRoot, { owner });
	}

	/**
	 * Records the state `owner`'s launch published and applies the change it made from `previous`:
	 * only client-wide fields it changed count, and a snapshot is not a change, so callers pass it
	 * as `previous`. Listeners hear once, whichever part changed. A connection that no longer owns
	 * the root is ignored.
	 */
	setRoute(
		familyRoot: string,
		owner: object,
		previous: AppState | undefined,
		next: AppState | undefined,
	): void {
		const route = this.#routes.get(familyRoot);
		if (route?.owner !== owner) return;
		route.state = next;
		const changed = CLIENT_APP_STATE_KEYS.filter(
			(key) => next !== undefined && !sameValue(previous?.[key], next[key]),
		);
		if (changed.length === 0) {
			// Absent stays absent: an App without app state has none to fabricate from a route.
			this.#publish(this.#state);
			return;
		}
		const adopted: MutableAppState = { ...this.#state };
		for (const key of changed) copyField(adopted, key, next);
		this.#publish(adopted);
	}

	/** Forgets a route's state once its connection is gone, unless a replacement owns the root. */
	dropRoute(familyRoot: string, owner: object): void {
		if (this.#routes.get(familyRoot)?.owner !== owner) return;
		this.#routes.delete(familyRoot);
		this.#publish(this.#state);
	}

	apply(event: ObservedAppEvent): void {
		if (event.type === "app_state_updated") this.#applyHome(event.state);
		if (event.type !== "notice") return;
		if (this.#noticeListeners.size === 0) {
			this.#held.push(event);
			if (this.#held.length > 32) this.#held.shift();
		} else {
			for (const listener of [...this.#noticeListeners]) listener(event);
		}
	}

	/** A whole replacement from the home launch keeps the client-wide fields it did not change. */
	#applyHome(state: AppState): void {
		const previous = this.#home;
		this.#home = state;
		const replaced: MutableAppState = { ...state };
		for (const key of CLIENT_APP_STATE_KEYS)
			if (sameValue(previous?.[key], state[key])) copyField(replaced, key, this.#state);
		this.#publish(replaced);
	}

	#publish(state: AppState | undefined): void {
		this.#state = state;
		for (const listener of [...this.#stateListeners]) listener(state);
	}

	onState(listener: (state: AppState | undefined) => void): () => void {
		this.#stateListeners.add(listener);
		return () => this.#stateListeners.delete(listener);
	}

	/** Only the first listener receives held notices; later listeners receive live events. */
	onNotice(listener: (notice: AppNotice) => void): () => void {
		this.#noticeListeners.add(listener);
		if (this.#noticeListeners.size === 1) {
			for (const notice of this.#held.splice(0)) listener(notice);
		}
		return () => this.#noticeListeners.delete(listener);
	}

	clear(): void {
		this.#routes.clear();
		this.#held.length = 0;
		this.#stateListeners.clear();
		this.#noticeListeners.clear();
	}
}
