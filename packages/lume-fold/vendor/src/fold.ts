import type { Json } from "@repo/data";

// A fold reduces an ordered stream of inputs into a state, one input at a time, at a cost per input
// that does not grow with the inputs before it. A versioned JSON snapshot lets another process
// carry on from the input after the snapshot, even when the in-memory state is not itself JSON.

/**
 * A fold of inputs `I` into a state `S`. It sees each input once, in order. Raise `version` when
 * what the saved state means changes: a snapshot of another version is not loaded, and the reader
 * folds again from the first input.
 */
export interface Fold<S, I> {
	/** Names the fold in its snapshots; a snapshot of another fold is never loaded. */
	readonly name: string;
	readonly version: number;
	/** A new state, before any input. */
	initial(): S;
	/**
	 * Folds `input` into `state`, which it changes in place; returns whether it changed. An input
	 * the state cannot take is the fold's to record in the state, not to throw.
	 */
	step(state: S, input: I): boolean;
	/**
	 * Where `input` stands in its stream, for an input a reader can resume after; a snapshot keeps
	 * the latest one read. Without it a snapshot names no position.
	 */
	position?(input: I): string | undefined;
	/** The state as JSON. The folder copies it, so the state may hold on to what it returns. */
	save(state: S): Json;
	/** A state from what `save` gave, or what `window` gave, or undefined when it cannot be read. */
	load(saved: Json): S | undefined;
	/**
	 * The state cut for a reader that joins now, when the fold keeps more than one reader needs:
	 * every unit an input is expected to change, whole, and the latest other units, together within
	 * about `bytes` of saved JSON and at least one of them when any exists. A unit is the fold's
	 * smallest piece a reader may hold or leave out, named by a key unique in the state. A state
	 * loaded from a window is given its `earlier` as `floor`: it holds none of the units the window
	 * left out, so the cut names no unit before `floor` as `earlier`, and names one whenever it
	 * leaves a unit out, `floor` itself when it reaches it.
	 */
	window?(state: S, bytes: number, floor?: string): FoldWindow;
	/**
	 * The units strictly before the unit `before` in the fold's order, skipping none, oldest first,
	 * back to about `bytes` and at least one; undefined when the state has no unit `before`.
	 */
	page?(state: S, before: string, bytes: number): FoldPage | undefined;
	/**
	 * How many inputs read into `state` had an effect on a unit it does not hold, one a window left
	 * out. The fold skips that effect and applies the rest, so what `state` holds stays equal to the
	 * whole state's copy, but a unit a reader read with `page` may have changed since.
	 */
	outside?(state: S): number;
}

/** A fold's state cut to a window (`Fold.window`). */
export interface FoldWindow {
	/** Saved state that `load` reads, as it reads what `save` gives. */
	readonly saved: Json;
	/**
	 * The key of the first unit of the latest units, when older units were left out. The units
	 * before it that the window holds may still change; the ones it left out do not.
	 */
	readonly earlier?: string;
	/** The whole state's saved size in bytes, as the fold counts it. */
	readonly size: number;
}

/** Units before a key (`Fold.page`). */
export interface FoldPage {
	readonly page: Json;
	/** The key of the oldest unit given, when older ones remain. */
	readonly earlier?: string;
}

/** The version of the snapshot's envelope. */
export const SNAPSHOT_VERSION = 1;

/** A fold's state as one process saved it, for another to carry on from the input after `after`. */
export interface Snapshot {
	readonly v: typeof SNAPSHOT_VERSION;
	readonly fold: string;
	readonly version: number;
	/** The position of the latest input folded that had one. */
	readonly after?: string;
	readonly state: Json;
	/** The key of the state's first latest unit, when it is a window that left older units out. */
	readonly earlier?: string;
}

/** One fold carried along its inputs. */
export interface Folder<S, I> {
	/** The state; it changes in place as inputs are read, and is replaced by `load`. */
	readonly state: S;
	/**
	 * The position of the latest input read that had one, or the snapshot's: a reader resumes its
	 * stream after it. Undefined for a folder that started from nothing, also when the snapshot it
	 * was given was another fold's or version's or could not be loaded.
	 */
	readonly after: string | undefined;
	/** Reads one input; returns whether the state changed. */
	read(input: I): boolean;
	/** The state saved whole; it carries the `earlier` of the window it was loaded from. */
	snapshot(): Snapshot;
	/**
	 * The state cut to a window of about `bytes` (`Fold.window`), with the fold's size of the whole;
	 * undefined for a fold without `window`. A folder loaded from a window cuts from what it holds:
	 * its window starts no earlier than the loaded one's `earlier`.
	 */
	window(bytes: number): { readonly snapshot: Snapshot; readonly size: number } | undefined;
	/**
	 * The units before `before` (`Fold.page`); undefined for a fold without `page`, and for a folder
	 * loaded from a window, which lacks what it left out.
	 */
	page(before: string, bytes: number): FoldPage | undefined;
	/**
	 * Goes up when a unit the folder does not hold may have changed: an input it read addressed one
	 * (`Fold.outside`), or `load` replaced the state with one cut after inputs it never read. Pages
	 * read at another generation may be stale: drop them and page again.
	 */
	readonly pageGeneration: number;
	/**
	 * Carries on from `from` in place of everything read, as a folder started from it would:
	 * returns false, changing nothing, unless it is a snapshot of this fold at this version that
	 * loads. The state is then another object; read it again through `state`.
	 */
	load(from: Snapshot): boolean;
}

/**
 * A folder of `fold`, from `from` when it is a snapshot of this fold at this version that loads,
 * else from the fold's initial state.
 */
export function folder<S, I>(fold: Fold<S, I>, from?: Snapshot): Folder<S, I> {
	const loaded = from === undefined ? undefined : loadSnapshot(fold, from);
	let state = loaded ?? fold.initial();
	let after = loaded === undefined ? undefined : from?.after;
	// What a loaded window left out: the folder holds nothing before it, whatever it reads.
	let earlier = loaded === undefined ? undefined : from?.earlier;
	// The generation of the states replaced by `load`, each load one more.
	let replaced = 0;
	const pageGeneration = () => replaced + (fold.outside?.(state) ?? 0);

	const envelope = (state: Json, cut: string | undefined): Snapshot => ({
		v: SNAPSHOT_VERSION,
		fold: fold.name,
		version: fold.version,
		...(after === undefined ? {} : { after }),
		// A copy: the state goes on changing in place after the snapshot.
		state: structuredClone(state),
		...(cut === undefined ? {} : { earlier: cut }),
	});

	return {
		get state() {
			return state;
		},
		get after() {
			return after;
		},
		get pageGeneration() {
			return pageGeneration();
		},
		read(input) {
			const changed = fold.step(state, input);
			after = fold.position?.(input) ?? after;
			return changed;
		},
		snapshot: () => envelope(fold.save(state), earlier),
		window(bytes) {
			const cut = fold.window?.(state, bytes, earlier);
			if (cut === undefined) return undefined;
			// A cut that left nothing out still lacks what the loaded window left out.
			return { snapshot: envelope(cut.saved, cut.earlier ?? earlier), size: cut.size };
		},
		page(before, bytes) {
			const page = earlier === undefined ? fold.page?.(state, before, bytes) : undefined;
			return page === undefined ? undefined : structuredClone(page);
		},
		load(snapshot) {
			const loaded = loadSnapshot(fold, snapshot);
			if (loaded === undefined) return false;
			replaced = pageGeneration() + 1;
			state = loaded;
			after = snapshot.after;
			earlier = snapshot.earlier;
			return true;
		},
	};
}

function loadSnapshot<S, I>(fold: Fold<S, I>, snapshot: Snapshot): S | undefined {
	const current =
		snapshot.v === SNAPSHOT_VERSION &&
		snapshot.fold === fold.name &&
		snapshot.version === fold.version;
	// Its own copy: a snapshot may be loaded more than once.
	return current ? fold.load(structuredClone(snapshot.state)) : undefined;
}
