import type { Session } from "@repo/session-model";
import {
	mergeTranscriptTurn,
	PersistentList,
	retainTranscript,
	TranscriptPageIndex,
	type TranscriptView,
	type TurnView,
	transcript,
	transcriptPage,
	transcriptPrefix,
} from "@repo/transcript";
import { type ClientLimits, clientLimits } from "./limits";
import { asError, unlessAborted } from "./retry";
import type { SessionWatch } from "./watch-session";

export type TranscriptBoundary =
	| { readonly state: "start" }
	| { readonly state: "earlier" | "loading"; readonly before: string }
	| { readonly state: "error"; readonly before: string; readonly error: string };

type Basis = Pick<
	SessionWatch<TranscriptView>,
	"view" | "pageGeneration" | "snapshot" | "subscribe"
>;

/**
 * Earlier transcript units alongside a watch: held copies win and generation changes discard
 * pages. The caller owns the watch and Session; close releases only this store's subscription
 * and local waits. Retention is explicit, so a reader can protect its place while away from the tail.
 */
export class TranscriptPages {
	readonly #session: Pick<Session, "page">;
	readonly #watch: Basis;
	readonly #bytes: number;
	readonly #pageBytes: number;
	readonly #listeners = new Set<() => void>();
	readonly #off: () => void;
	readonly #work = { merge: 0, retain: 0 };
	readonly #index: TranscriptPageIndex;
	#basisTurns: TranscriptView["turns"] | undefined;
	#pagesChanged = true;
	#retainedBytes = 0;
	#pages = new Map<string, TurnView>();
	#merged = new Map<
		string,
		{ readonly held: TurnView; readonly page: TurnView; readonly turn: TurnView }
	>();
	#view: TranscriptView;
	#boundary: TranscriptBoundary = { state: "start" };
	#prefix: TranscriptView["missingPrefix"];
	#generation: number;
	#request: { readonly stop: AbortController; readonly done: Promise<void> } | undefined;
	#closed = false;
	#pruned = false;

	constructor(session: Pick<Session, "page">, watch: Basis, options: Partial<ClientLimits> = {}) {
		const limits = clientLimits(options);
		this.#index = new TranscriptPageIndex(() => this.#work.merge++);
		this.#session = session;
		this.#watch = watch;
		this.#bytes = limits.bytes;
		this.#pageBytes = limits.pageBytes;
		this.#generation = watch.pageGeneration;
		this.#view = watch.view;
		this.#index.read(watch.view);
		this.#retainedBytes = this.#index.bytes;
		this.#setBoundary(watch.snapshot().earlier);
		this.#markPrefix();
		this.#off = watch.subscribe(() => this.#changed());
	}

	get view(): TranscriptView {
		return this.#view;
	}
	get boundary(): TranscriptBoundary {
		return this.#boundary;
	}
	/** Unit bytes, not heap size or duplicated page anchors. */
	get retainedBytes(): number {
		return this.#retainedBytes;
	}
	/** Cumulative transcript-unit visits, including comparisons in revised list leaves. */
	get work(): Readonly<{ merge: number; retain: number }> {
		return this.#work;
	}

	/** Retention removed a prefix; a following reader should not immediately load it back. */
	get pruned(): boolean {
		return this.#pruned;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Loads one page, or explicitly retries an error; concurrent calls share the local wait. */
	loadEarlier(): Promise<void> {
		if (this.#request !== undefined) return this.#request.done;
		if (this.#closed || this.#boundary.state === "start") return Promise.resolve();
		const before = this.#boundary.before;
		const stop = new AbortController();
		const done = Promise.withResolvers<void>();
		this.#request = { stop, done: done.promise };
		this.#boundary = { state: "loading", before };
		this.#emit();
		this.#load(before, stop).then(done.resolve, done.reject);
		return done.promise;
	}

	/** Applies the window edge rule; consumers call only where dropping earlier units is safe. */
	retain(): void {
		if (this.#closed || this.#pages.size === 0 || this.#boundary.state === "loading") return;
		const floor = this.#boundary.state === "start" ? undefined : this.#boundary.before;
		const candidates = new Map<string, TurnView>();
		const pinned = new Set<string>();
		for (const page of this.#pages.values()) {
			this.#work.retain++;
			const turn = this.#index.subset(page);
			if (turn) {
				candidates.set(turn.item, turn);
				const held = this.#index.get(turn.item);
				if (held && this.#index.isOpen(held)) pinned.add(turn.item);
			}
		}
		const edge = this.#index.edge();
		if (edge) {
			const previous = candidates.get(edge.item);
			candidates.set(
				edge.item,
				previous === undefined ? edge : mergeTranscriptTurn(previous, edge),
			);
		}
		const turns = [...candidates.values()].sort((a, b) => a.position - b.position);
		const protectedTurns = turns.flatMap((turn) => {
			const kept = this.#index.subset(turn, true);
			return kept === undefined ? [] : [kept];
		});
		const retained = retainTranscript(
			{ turns: PersistentList.from(turns) },
			{ turns: PersistentList.from(protectedTurns) },
			this.#bytes,
			floor,
			{ protectedBytes: this.#index.bytes, pinned, visit: () => this.#work.retain++ },
		);
		if (!retained.dropped) return;
		const kept = new Map([...retained.view.turns].map((turn) => [turn.item, turn]));
		// Clip the original fetched units, never adopt authoritative watch-only units or heads.
		const pages = new Map<string, TurnView>();
		for (const page of this.#pages.values()) {
			const turn = kept.get(page.item);
			if (turn !== undefined)
				pages.set(
					page.item,
					clipPage(page, turn, () => this.#work.retain++),
				);
		}
		this.#pages = pages;
		this.#pagesChanged = true;
		this.#merged.clear();
		this.#setBoundary(retained.earlier);
		this.#merge();
		this.#pruned = true;
		this.#emit();
	}

	/** Idempotently cancels local waits; late wire responses are observed but never adopted. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#off();
		this.#request?.stop.abort();
		this.#request = undefined;
		this.#pages.clear();
		this.#merged.clear();
		this.#view = this.#watch.view;
		this.#listeners.clear();
	}

	async #load(before: string, stop: AbortController): Promise<void> {
		try {
			if (stop.signal.aborted) return;
			const result = await unlessAborted(
				this.#session.page({
					fold: transcript.name,
					version: transcript.version,
					before,
					bytes: this.#pageBytes,
				}),
				stop.signal,
			);
			if (result === undefined || stop.signal.aborted) return;
			for (const turn of transcriptPage(result.value.page)) {
				const held = this.#pages.get(turn.item);
				this.#pages.set(turn.item, held === undefined ? turn : mergeTranscriptTurn(held, turn));
				this.#pagesChanged = true;
			}
			this.#setBoundary(result.value.earlier);
			this.#merge();
		} catch (error) {
			if (!stop.signal.aborted)
				this.#boundary = { state: "error", before, error: asError(error).message };
		} finally {
			if (this.#request?.stop === stop) {
				this.#request = undefined;
				this.#emit();
			}
		}
	}

	#changed(): void {
		if (this.#generation !== this.#watch.pageGeneration) {
			this.#generation = this.#watch.pageGeneration;
			this.#request?.stop.abort();
			this.#request = undefined;
			this.#pages.clear();
			this.#merged.clear();
			this.#index.read(this.#watch.view);
			this.#setBoundary(this.#watch.snapshot().earlier);
			this.#pruned = false;
		}
		this.#merge();
		this.#emit();
	}

	#setBoundary(before: string | undefined): void {
		this.#boundary = boundary(before);
		this.#prefix = transcriptPrefix(before, (run) => {
			const owner = this.#index.ownerOfRun(run);
			if (owner !== undefined) return owner;
			for (const page of this.#pages.values()) {
				this.#work.merge++;
				if (page.item === run) return page.item;
				for (const linked of page.linked) {
					this.#work.merge++;
					if (linked.item === run) return page.item;
				}
			}
			return undefined;
		});
	}

	#markPrefix(): void {
		if (this.#prefix !== undefined) this.#view = { ...this.#view, missingPrefix: this.#prefix };
	}

	#merge(): void {
		this.#mergeTurns();
		this.#markPrefix();
	}

	#mergeTurns(): void {
		const basis = this.#watch.view;
		const removed = this.#index.read(basis);
		for (const item of removed) {
			this.#pages.delete(item);
			this.#merged.delete(item);
			this.#pagesChanged = true;
		}
		if (this.#pages.size === 0) {
			this.#view = basis;
			this.#retainedBytes = this.#index.bytes;
			this.#basisTurns = basis.turns;
			return;
		}
		if (this.#basisTurns === basis.turns && !this.#pagesChanged) {
			this.#view = { ...basis, turns: this.#view.turns };
			return;
		}
		const merged = new Map<
			string,
			{ readonly held: TurnView; readonly page: TurnView; readonly turn: TurnView }
		>();
		let turns = PersistentList.empty<TurnView>();
		let cursor = 0;
		let additional = 0;
		for (const page of [...this.#pages.values()].sort((a, b) => a.position - b.position)) {
			this.#work.merge++;
			const held = this.#index.get(page.item);
			const at = this.#index.index(page.item) ?? this.#index.before(page.position);
			const previous = this.#merged.get(page.item);
			const turn =
				previous !== undefined && previous.held === held && previous.page === page
					? previous.turn
					: this.#index.merge(page);
			if (held !== undefined) merged.set(page.item, { held, page, turn });
			turns = turns.concat(basis.turns.slice(cursor, at), PersistentList.from([turn]));
			cursor = held === undefined ? at : at + 1;
			additional += this.#index.additionalBytes(page);
		}
		turns = turns.concat(basis.turns.slice(cursor));
		this.#merged = merged;
		this.#view = { ...basis, turns };
		this.#basisTurns = basis.turns;
		this.#pagesChanged = false;
		this.#retainedBytes = this.#index.bytes + additional;
	}

	#emit(): void {
		for (const listener of [...this.#listeners]) listener();
	}
}

function boundary(before: string | undefined): TranscriptBoundary {
	return before === undefined ? { state: "start" } : { state: "earlier", before };
}

/** Keep only delivered page units whose identities survived retention. */
function clipPage(page: TurnView, kept: TurnView, visit: () => void): TurnView {
	const parts = (run: Pick<TurnView, "parts">, kept: Pick<TurnView, "parts">) => {
		const ids = new Set([...kept.parts].map((part) => part.id));
		return PersistentList.from(
			[...run.parts].filter((part) => {
				visit();
				return ids.has(part.id);
			}),
		);
	};
	const linked = new Map([...kept.linked].map((run) => [run.item, run]));
	return {
		...page,
		parts: parts(page, kept),
		linked: PersistentList.from(
			[...page.linked].flatMap((run) => {
				const current = linked.get(run.item);
				return current === undefined ? [] : [{ ...run, parts: parts(run, current) }];
			}),
		),
	};
}

/** A one-shot conversation import, never the default live read. A snapshot protocol has no
 * earlier-page cursor to give its caller, so it must either reach the start or fail explicitly. */
export async function completeTranscript(
	session: Pick<Session, "page">,
	watch: Basis,
	budget = 64 * 1024 * 1024,
): Promise<TranscriptView> {
	const generation = watch.pageGeneration;
	const pages = new TranscriptPages(session, watch);
	try {
		const seen = new Set<string>();
		for (;;) {
			if (generation !== watch.pageGeneration)
				throw new Error("Transcript changed during import; retry.");
			if (pages.retainedBytes > budget)
				throw new Error("Transcript exceeds the import budget; use a paged reader.");
			const boundary = pages.boundary;
			if (boundary.state === "start") return pages.view;
			if (boundary.state === "error") throw new Error(boundary.error);
			if (seen.has(boundary.before)) throw new Error("Repeated transcript cursor during import.");
			seen.add(boundary.before);
			await pages.loadEarlier();
		}
	} finally {
		pages.close();
	}
}
