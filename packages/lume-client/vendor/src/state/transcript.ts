import type { EntryAnchor, SessionEntry } from "@repo/protocol";

export interface TranscriptEntry {
	readonly anchor: EntryAnchor;
	readonly entry: SessionEntry;
}

/**
 * Durable entries in append order. Read it by position (`length`, `at`), by iteration or through
 * `slice`, never by index syntax: the client's own transcripts share storage between versions. A
 * plain array is a valid transcript, which is what tests and hosts build by hand.
 */
export interface Transcript extends Iterable<TranscriptEntry> {
	readonly length: number;
	at(index: number): TranscriptEntry | undefined;
	slice(start?: number, end?: number): TranscriptEntry[];
}

/** Measured sizes by entry object, so an entry is walked once however many transcripts hold it. */
const entrySizes = new WeakMap<SessionEntry, number>();

/**
 * Estimated memory of an entry's data: one unit per string character, object keys included, and
 * eight per other scalar (number, boolean or null). Array indices are not counted, as they are
 * absent from encoded JSON. It is a budget unit, not an exact heap size, and tracks the text that
 * dominates a long Session. Measured on first use and remembered for the entry.
 */
function entrySize(entry: SessionEntry): number {
	let size = entrySizes.get(entry);
	if (size === undefined) {
		size = sizeOf(entry);
		entrySizes.set(entry, size);
	}
	return size;
}

/**
 * Walks `root` with an explicit stack: entries are valid JSON of any depth, which recursion would
 * overflow, and members are read in place, since this runs in the per-frame prune check and
 * materializing a pair per member of a wide array stalls the first frame.
 */
function sizeOf(root: unknown): number {
	let size = 0;
	const containers: object[] = [];
	// Scalars are counted where they are found; only containers wait on the stack.
	const visit = (value: unknown): void => {
		if (typeof value === "string") size += value.length;
		else if (typeof value === "object" && value !== null) containers.push(value);
		else if (value !== undefined) size += 8;
	};

	visit(root);
	for (let container = containers.pop(); container !== undefined; container = containers.pop()) {
		if (Array.isArray(container)) {
			for (let index = 0; index < container.length; index += 1) visit(container[index]);
			continue;
		}
		for (const key in container) {
			if (!Object.hasOwn(container, key)) continue;
			size += key.length;
			visit((container as Record<string, unknown>)[key]);
		}
	}
	return size;
}

/**
 * The estimated size of `transcript`'s entries from position `start` on (see `entrySize`). Constant
 * time for the client's transcripts, which total their entries as they grow; other transcripts sum
 * the remembered sizes.
 */
export function transcriptSize(transcript: Transcript, start = 0): number {
	if (transcript instanceof AppendOnlyTranscript) return transcript.sizeFrom(start);
	let size = 0;
	for (let index = start; index < transcript.length; index += 1)
		size += entrySize((transcript.at(index) as TranscriptEntry).entry);
	return size;
}

/** The position of the entry with `entryId`, or -1. Constant time for the client's transcripts. */
export function transcriptIndexOf(transcript: Transcript, entryId: string): number {
	if (transcript instanceof AppendOnlyTranscript) return transcript.indexOf(entryId);
	let index = 0;
	for (const item of transcript) {
		if (item.anchor.entryId === entryId) return index;
		index += 1;
	}
	return -1;
}

/** `transcript` with `item` appended; amortized constant time once the transcript is the client's. */
export function appendTranscript(transcript: Transcript, item: TranscriptEntry): Transcript {
	const log =
		transcript instanceof AppendOnlyTranscript ? transcript : AppendOnlyTranscript.from(transcript);
	return log.append(item);
}

/** A client transcript holding `entries`, for state rebuilt from pages or a prune. */
export function transcriptOf(entries: Iterable<TranscriptEntry>): Transcript {
	return AppendOnlyTranscript.from(entries);
}

/**
 * Whether `transcript` starts with every entry of `base`, so a reader that derived state from
 * `base` can extend it with the remaining entries. Constant time when `transcript` was appended
 * from `base`; otherwise compares entries by identity.
 */
export function extendsTranscript(transcript: Transcript, base: Transcript): boolean {
	if (base.length > transcript.length) return false;
	if (transcript instanceof AppendOnlyTranscript && transcript.sharesPrefix(base)) return true;
	for (let index = 0; index < base.length; index += 1)
		if (transcript.at(index) !== base.at(index)) return false;
	return true;
}

/**
 * Storage shared by transcripts appended from one another. Entries are only ever pushed, so each
 * transcript is a prefix of its store and an entry's position never changes.
 */
interface Store {
	readonly entries: TranscriptEntry[];
	readonly positions: Map<string, number>;
	/**
	 * `totals[i]` is the size of the entries before position `i`. Extended on demand, by the first
	 * size read after entries arrive, so appending never reads an entry.
	 */
	readonly totals: number[];
}

function push(store: Store, item: TranscriptEntry): void {
	store.positions.set(item.anchor.entryId, store.entries.length);
	store.entries.push(item);
}

/**
 * An immutable transcript that appends without copying. Appending to the newest transcript of a
 * store pushes onto the store and returns a longer view of it; earlier views keep their length,
 * so they still read exactly their own entries. Appending to an older view, as when a reducer is
 * applied twice to one state, copies that view into a new store.
 */
class AppendOnlyTranscript implements Transcript {
	readonly #store: Store;
	readonly length: number;

	constructor(store: Store, length: number) {
		this.#store = store;
		this.length = length;
	}

	static from(entries: Iterable<TranscriptEntry>): AppendOnlyTranscript {
		const store: Store = { entries: [], positions: new Map(), totals: [0] };
		for (const item of entries) push(store, item);
		return new AppendOnlyTranscript(store, store.entries.length);
	}

	at(index: number): TranscriptEntry | undefined {
		const position = this.#position(index);
		return position >= 0 && position < this.length ? this.#store.entries[position] : undefined;
	}

	slice(start = 0, end = this.length): TranscriptEntry[] {
		const clamp = (index: number) => Math.min(this.length, Math.max(0, this.#position(index)));
		return this.#store.entries.slice(clamp(start), clamp(end));
	}

	*[Symbol.iterator](): Iterator<TranscriptEntry> {
		for (let index = 0; index < this.length; index += 1)
			yield this.#store.entries[index] as TranscriptEntry;
	}

	indexOf(entryId: string): number {
		const position = this.#store.positions.get(entryId);
		return position !== undefined && position < this.length ? position : -1;
	}

	append(item: TranscriptEntry): AppendOnlyTranscript {
		const store =
			this.length === this.#store.entries.length
				? this.#store
				: AppendOnlyTranscript.from(this.slice()).#store;
		push(store, item);
		return new AppendOnlyTranscript(store, store.entries.length);
	}

	sizeFrom(start: number): number {
		const { entries, totals } = this.#store;
		while (totals.length <= this.length)
			totals.push(
				(totals.at(-1) as number) +
					entrySize((entries[totals.length - 1] as TranscriptEntry).entry),
			);

		const from = Math.min(this.length, Math.max(0, this.#position(start)));
		return (totals[this.length] as number) - (totals[from] as number);
	}

	/** Whether `base` is this transcript's first `base.length` entries, known without reading them. */
	sharesPrefix(base: Transcript): boolean {
		return base instanceof AppendOnlyTranscript && base.#store === this.#store;
	}

	toJSON(): TranscriptEntry[] {
		return this.slice();
	}

	/** Arrays truncate fractional indices toward zero, read NaN as 0 and count negatives from the end. */
	#position(index: number): number {
		const whole = Math.trunc(index) || 0;
		return whole < 0 ? this.length + whole : whole;
	}
}
