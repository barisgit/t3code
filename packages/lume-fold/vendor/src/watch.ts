import { type Fold, type Folder, folder, type Snapshot } from "./fold";

// The subscription every frontend adapts: a value that stays the same object until a read changes
// it, and a listener told after each change. It is the store contract React's
// `useSyncExternalStore(subscribe, getSnapshot)` reads, so a React adapter is one call, and a
// terminal view schedules a frame from the listener.

/** What a frontend reads: a view kept current, and a subscription to its changes. */
export interface Watch<V> {
	/** The view of everything read so far: the same value until a read changes the state. */
	readonly view: V;
	/** Calls `listener` after a read changed the view; returns the unsubscribe. */
	subscribe(listener: () => void): () => void;
}

/** A watch the reader feeds: a fold, its view, and the stream position to resume after. */
export interface Watcher<S, I, V>
	extends Watch<V>,
		Pick<Folder<S, I>, "after" | "snapshot" | "pageGeneration"> {
	/**
	 * Reads one input; returns whether the view changed, after telling the listeners, who are told
	 * too when only `pageGeneration` moved.
	 */
	read(input: I): boolean;
	/** Reads every input of a batch, such as a replay, and tells the listeners once. */
	readAll(inputs: Iterable<I>): boolean;
	/**
	 * The sole writer reduces a replay as it arrives, then notifies once, even when the source
	 * ended with an error after delivering a prefix. The writer must await this before feeding
	 * more inputs through the watcher.
	 */
	batch<T>(write: (fold: Pick<Folder<S, I>, "read" | "load">) => Promise<T>): Promise<T>;
	/**
	 * Carries on from `from` in place of everything read (`Folder.load`), then reads `inputs`, and
	 * tells the listeners once. Returns false, changing nothing and reading nothing, when the fold
	 * does not load `from`.
	 */
	load(from: Snapshot, inputs?: Iterable<I>): boolean;
}

/**
 * Folds inputs with `fold` and shows them through `view`, from `from` when it is a snapshot the
 * fold loads. `view` is one reader's projection: it is called only when the view is read after a
 * change, and may keep what it showed to reuse it, so give each watch its own.
 */
export function watch<S, I, V>(
	fold: Fold<S, I>,
	view: (state: S) => V,
	from?: Snapshot,
): Watcher<S, I, V> {
	const folded = folder(fold, from);
	const listeners = new Set<() => void>();
	let shown: { readonly view: V } | undefined;

	const tell = () => {
		shown = undefined;
		for (const listener of [...listeners]) listener();
	};
	return {
		get view() {
			shown ??= { view: view(folded.state) };
			return shown.view;
		},
		get after() {
			return folded.after;
		},
		get pageGeneration() {
			return folded.pageGeneration;
		},
		snapshot: () => folded.snapshot(),
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		read(input) {
			const generation = folded.pageGeneration;
			const changed = folded.read(input);
			if (changed || folded.pageGeneration !== generation) tell();
			return changed;
		},
		readAll(inputs) {
			const generation = folded.pageGeneration;
			let changed = false;
			for (const input of inputs) changed = folded.read(input) || changed;
			if (changed || folded.pageGeneration !== generation) tell();
			return changed;
		},
		async batch(write) {
			const generation = folded.pageGeneration;
			let changed = false;
			try {
				return await write({
					read(input) {
						const applied = folded.read(input);
						changed ||= applied;
						return applied;
					},
					load: (snapshot) => folded.load(snapshot),
				});
			} finally {
				if (changed || folded.pageGeneration !== generation) tell();
			}
		},
		load(snapshot, inputs = []) {
			if (!folded.load(snapshot)) return false;
			for (const input of inputs) folded.read(input);
			tell();
			return true;
		},
	};
}
