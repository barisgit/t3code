import { PersistentList } from "../list";
import { pinsPart } from "../settle";
import type { LinkedRunView, TranscriptView, TurnPart, TurnView } from "../view-types";
import {
	mergeTranscriptTurn,
	type TranscriptLookup,
	transcriptHeadBytes,
	transcriptPartBytes,
} from "./pages";

type Run = Pick<TurnView, "item" | "state" | "parts">;
interface Parts {
	readonly bytes: number;
	readonly open: boolean;
	readonly last?: TurnPart;
}
interface Runs {
	readonly bytes: number;
	readonly open: boolean;
	readonly last?: LinkedRunView;
}
interface Turns {
	readonly bytes: number;
	readonly last?: TurnView;
}
interface IndexedRun {
	readonly owner: string;
	readonly parts: PersistentList<TurnPart>;
	readonly at: Map<string, number>;
}

/** An incremental index of the authoritative watch, never a second owner of its units. */
export class TranscriptPageIndex implements TranscriptLookup {
	readonly #visit: () => void;
	readonly #at = new Map<string, number>();
	readonly #runs = new Map<string, IndexedRun>();
	readonly #linked = new Map<string, Map<string, number>>();
	readonly #parts: (parts: PersistentList<TurnPart>) => Parts;
	readonly #linkedSummary: (runs: PersistentList<LinkedRunView>) => Runs;
	readonly #turnsSummary: (turns: PersistentList<TurnView>) => Turns;
	#turns = PersistentList.empty<TurnView>();
	#positions = PersistentList.empty<number>();
	#summary: Turns = { bytes: 0 };

	constructor(visit: () => void) {
		this.#visit = visit;
		this.#parts = PersistentList.summary<TurnPart, Parts>(
			{ bytes: 0, open: false },
			(part) => {
				visit();
				return {
					bytes: transcriptPartBytes(part),
					open: pinsPart(part),
					last: part,
				};
			},
			(a, b) => ({
				bytes: a.bytes + b.bytes,
				open: a.open || b.open,
				...lastOf(a.last, b.last),
			}),
		);
		this.#linkedSummary = PersistentList.summary<LinkedRunView, Runs>(
			{ bytes: 0, open: false },
			(run) => {
				visit();
				const parts = this.#parts(run.parts);
				return {
					bytes: parts.bytes,
					open: this.openRun(run) || parts.open,
					...(parts.last === undefined ? {} : { last: run }),
				};
			},
			(a, b) => ({
				bytes: a.bytes + b.bytes,
				open: a.open || b.open,
				...lastOf(a.last, b.last),
			}),
		);
		this.#turnsSummary = PersistentList.summary<TurnView, Turns>(
			{ bytes: 0 },
			(turn) => {
				visit();
				const parts = this.#parts(turn.parts),
					linked = this.#linkedSummary(turn.linked);
				return {
					bytes: transcriptHeadBytes(turn) + parts.bytes + linked.bytes,
					...(this.openRun(turn) || parts.open || linked.open ? {} : { last: turn }),
				};
			},
			(a, b) => ({
				bytes: a.bytes + b.bytes,
				...lastOf(a.last, b.last),
			}),
		);
	}

	get bytes(): number {
		return this.#summary.bytes;
	}

	/** Update from shared list paths; a rebuilt list deliberately compares all changed entries. */
	read(view: TranscriptView): readonly string[] {
		if (view.turns === this.#turns) return [];
		const changed = [...view.turns.changes(this.#turns, this.#visit)];
		const removed: string[] = [];
		for (const index of changed) {
			const old = this.#turns.at(index),
				next = view.turns.at(index);
			if (old && old.item !== next?.item) {
				removed.push(old.item);
				this.#at.delete(old.item);
				this.#runs.delete(old.item);
				for (const run of old.linked) this.#runs.delete(run.item);
				this.#linked.delete(old.item);
			}
		}
		for (const index of changed) {
			const old = this.#turns.at(index),
				next = view.turns.at(index);
			if (!next) continue;
			this.#at.set(next.item, index);
			this.indexRun(next, next.item);
			this.#positions =
				index === this.#positions.length
					? this.#positions.push(next.position)
					: this.#positions.with(index, next.position);
			this.indexLinked(next, old?.item === next.item ? old : undefined);
		}
		while (this.#positions.length > view.turns.length) this.#positions = this.#positions.pop();
		this.#turns = view.turns;
		this.#summary = this.#turnsSummary(view.turns);
		return removed.filter((item) => this.get(item) === undefined);
	}

	private indexLinked(next: TurnView, old: TurnView | undefined): void {
		let linked = this.#linked.get(next.item);
		if (!linked) {
			linked = new Map();
			this.#linked.set(next.item, linked);
		}
		const changes = [...next.linked.changes(old?.linked ?? PersistentList.empty(), this.#visit)];
		for (const at of changes) {
			const before = old?.linked.at(at),
				run = next.linked.at(at);
			if (before && before.item !== run?.item) {
				linked.delete(before.item);
				this.#runs.delete(before.item);
			}
		}
		for (const at of changes) {
			const run = next.linked.at(at);
			if (run) {
				linked.set(run.item, at);
				this.indexRun(run, next.item);
			}
		}
	}

	/** Rank lookup uses admission metadata, not transcript-unit traversal. */
	before(position: number): number {
		let low = 0,
			high = this.#positions.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if ((this.#positions.at(mid) ?? Infinity) < position) low = mid + 1;
			else high = mid;
		}
		return low;
	}

	/** Watch copies of just the page's delivered units; no whole held history is enumerated. */
	subset(page: TurnView, onlyProtected = false): TurnView | undefined {
		const held = this.get(page.item);
		if (onlyProtected && held === undefined) return undefined;
		const take = (run: Run) =>
			PersistentList.from(
				[...run.parts].flatMap((part) => {
					const current = this.part(run.item, part.id);
					if (current !== undefined) return [current];
					return onlyProtected ? [] : [part];
				}),
			);
		const parts = take(page);
		const linked = PersistentList.from(
			[...page.linked].map((run) => {
				const at = held === undefined ? undefined : this.linked(held.item, run.item);
				const current = at === undefined ? undefined : held?.linked.at(at);
				return { ...(current ?? run), parts: take(run) };
			}),
		);
		return { ...(held ?? page), parts, linked };
	}

	/** Bytes added by this page beyond the authority; called when the merge changes. */
	additionalBytes(page: TurnView): number {
		this.#visit();
		let size = this.get(page.item) === undefined ? transcriptHeadBytes(page) : 0;
		for (const run of [page, ...page.linked])
			for (const part of run.parts)
				if (this.part(run.item, part.id) === undefined) size += transcriptPartBytes(part);
		return size;
	}

	/** The turn whose own or linked run this index holds; no part traversal. */
	ownerOfRun(run: string): string | undefined {
		this.#visit();
		return this.#runs.get(run)?.owner;
	}

	get(item: string): TurnView | undefined {
		const at = this.#at.get(item);
		return at === undefined ? undefined : this.#turns.at(at);
	}
	index(item: string): number | undefined {
		return this.#at.get(item);
	}
	part(run: string, id: string): TurnPart | undefined {
		this.#visit();
		const held = this.#runs.get(run),
			at = held?.at.get(id);
		return at === undefined ? undefined : held?.parts.at(at);
	}
	linked(turn: string, run: string): number | undefined {
		this.#visit();
		return this.#linked.get(turn)?.get(run);
	}
	isOpen(turn: TurnView): boolean {
		return (
			this.openRun(turn) || this.#parts(turn.parts).open || this.#linkedSummary(turn.linked).open
		);
	}

	/** Only the final settled unit is needed to choose a suffix when all fetched units drop. */
	edge(): TurnView | undefined {
		const turn = this.#summary.last;
		if (!turn) return undefined;
		const linked = this.#linkedSummary(turn.linked).last;
		const run = linked ?? turn,
			part = this.#parts(run.parts).last;
		return {
			...turn,
			parts: linked === undefined && part ? PersistentList.from([part]) : PersistentList.empty(),
			linked:
				linked && part
					? PersistentList.from([{ ...linked, parts: PersistentList.from([part]) }])
					: PersistentList.empty(),
		};
	}

	merge(page: TurnView): TurnView {
		const held = this.get(page.item);
		return held === undefined ? page : mergeTranscriptTurn(held, page, this);
	}

	private openRun(run: Run): boolean {
		return run.state === "pending" || run.state === "running" || run.state === "held";
	}

	private indexRun(run: Run, owner: string): void {
		const old = this.#runs.get(run.item),
			at = old?.at ?? new Map<string, number>();
		const changes = [...run.parts.changes(old?.parts ?? PersistentList.empty(), this.#visit)];
		for (const index of changes) {
			const before = old?.parts.at(index),
				next = run.parts.at(index);
			if (before && before.id !== next?.id) at.delete(before.id);
		}
		for (const index of changes) {
			const next = run.parts.at(index);
			if (next) at.set(next.id, index);
		}

		this.#runs.set(run.item, { owner, parts: run.parts, at });
	}
}

function lastOf<T>(a: T | undefined, b: T | undefined): { readonly last?: T } {
	const last = b ?? a;
	return last === undefined ? {} : { last };
}
