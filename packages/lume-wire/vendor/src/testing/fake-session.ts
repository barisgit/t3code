import type { Json, JsonSchema } from "@repo/data";
import type { FoldPage } from "@repo/fold";
import {
	type CallRecord,
	type CallsQuery,
	type CompactResult,
	type CompleteOutcome,
	checkedEvents,
	type Entry,
	type EventsOptions,
	type InboxItem,
	type PageOptions,
	type Receipt,
	type SendOptions,
	type Session,
	type SessionEvent,
	type SessionFold,
	type SessionInfo,
	type SessionStatus,
	type Submission,
	UnknownUnitError,
	type WaitInfo,
	type WatchItem,
	type WatchOptions,
	waitId,
} from "@repo/session-model";
import { checkCursor, cursorOf, type Recorded } from "./fake-cursors";
import { foldAll, served } from "./fake-folds";

// One fake Session's record: a log of entries, each giving its recorded events with the kernel's
// cursors, live events beside them, an inbox that runs one item at a time, waits completed from
// outside, and handles that are views over it. Enough of a kernel's behaviour for the wire's tests;
// nothing durable.

/** What a fake harness sees of its run. */
export interface FakeRun {
	readonly session: string;
	readonly item: string;
	readonly input: Json;
	readonly signal: AbortSignal;
	/** One streamed batch: sent live, then recorded as a `partial` of the run's one callback Call. */
	text(text: string): void;
	wait(
		key: string,
		options: { readonly title?: string; readonly schema: JsonSchema },
	): Promise<Json>;
}

/** A harness body: its result is the run's output. */
export type FakeHarness = (run: FakeRun) => Promise<Json>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A recorded event an entry gives, before the entry's seq and cursor are known. */
type Derived = DistributiveOmit<Exclude<Recorded, { readonly type: "entry" }>, "seq" | "cursor">;
/** A live event: it records nothing, so it has no cursor and is sent only to readers present. */
type Live = DistributiveOmit<Exclude<SessionEvent, Recorded>, "seq">;
type Logged = { readonly event: SessionEvent; readonly item?: string; readonly live: boolean };

/** An input item whose status the fake moves as the inbox runs. */
type Item = Omit<Extract<InboxItem, { readonly kind: "input" }>, "status"> & {
	status: InboxItem["status"];
};
interface Admitted {
	readonly item: Item;
	readonly result: Promise<Json>;
	settle(value: Json): void;
}
interface OpenWait {
	readonly info: WaitInfo;
	/** The run that asked, whose end cancels the wait if nothing answers it first. */
	readonly item: string;
	answer(value: Json): void;
}

const at = () => new Date(0).toISOString();

/** Waits until `wake` is called or `signal` aborts. */
class Feed {
	#wake: (() => void) | undefined;
	#next: Promise<void> = new Promise((wake) => {
		this.#wake = wake;
	});

	notify(): void {
		this.#wake?.();
		this.#next = new Promise((wake) => {
			this.#wake = wake;
		});
	}

	next(signal?: AbortSignal): Promise<void> {
		if (signal === undefined) return this.#next;
		return Promise.race([
			this.#next,
			new Promise<void>((wake) => {
				if (signal.aborted) wake();
				signal.addEventListener("abort", () => wake(), { once: true });
			}),
		]);
	}
}

export class FakeSession {
	readonly id: string;
	readonly harness: { readonly name: string; readonly version: number };
	readonly parent: string | undefined;
	readonly meta: Json | undefined;
	status: SessionStatus = "idle";
	/** The mark of this record's last write in a recent list; a test sets it to order records. */
	mark = 0n;
	/** Streams open on this record: a cancelled stream's reader has left. */
	readers = 0;
	readonly log: Logged[] = [];
	readonly #feed = new Feed();
	readonly #body: FakeHarness;
	readonly #admitted = new Map<string, Admitted>();
	readonly #queue: Admitted[] = [];
	readonly waits = new Map<string, OpenWait>();
	readonly #answered = new Set<string>();
	readonly #compactions = new Map<string, CompactResult>();
	#running: { readonly item: string; readonly abort: AbortController } | undefined;
	#last = 0;

	constructor(options: {
		id: string;
		harness: string;
		parent?: string;
		meta?: Json;
		body: FakeHarness;
	}) {
		this.id = options.id;
		this.harness = { name: options.harness, version: 1 };
		this.parent = options.parent;
		this.meta = options.meta;
		this.#body = options.body;
	}

	get lastSeq(): number {
		return this.#last;
	}

	info(tree: Pick<SessionInfo, "root" | "ancestors" | "children">): SessionInfo {
		return {
			id: this.id,
			harness: this.harness,
			status: this.status,
			...(this.parent === undefined ? {} : { parent: this.parent }),
			...(this.meta === undefined ? {} : { meta: this.meta }),
			...tree,
			lastSeq: this.lastSeq,
			updatedAt: at(),
			pending: this.#queue.length,
		};
	}

	/** Starts this record as a copy of `source`'s recorded log up to `atSeq`, as a fork does. */
	copyLog(source: FakeSession, atSeq = source.lastSeq): void {
		for (const logged of source.log)
			if (!logged.live && logged.event.seq <= atSeq) this.log.push(logged);
		this.#last = Math.min(atSeq, source.lastSeq);
	}

	/**
	 * Appends one entry under the next seq and the events it gives: the entry, then `derived`, each
	 * with its cursor. `make` receives the seq for a derived event that names it (a wait id). `item`
	 * places the events in that item's stream; `run` names the run that wrote the entry, as the
	 * kernel's `entry` event does.
	 */
	record(
		kind: string,
		data: Json,
		options: { readonly key?: string; readonly item?: string; readonly run?: string } = {},
		make: (seq: number) => readonly Derived[] = () => [],
	): number {
		this.#last += 1;
		const seq = this.#last;
		const entry: Entry = {
			seq,
			v: 1,
			owner: "kernel",
			kind,
			at: at(),
			...(options.key === undefined ? {} : { key: options.key }),
			data,
		};
		const item = options.item === undefined ? {} : { item: options.item };
		this.log.push({
			event: {
				seq,
				cursor: cursorOf(seq, "entry"),
				type: "entry",
				entry,
				...(options.run === undefined ? {} : { run: options.run }),
			},
			...item,
			live: false,
		});
		for (const body of make(seq)) {
			const event = { ...body, seq, cursor: cursorOf(seq, body.type) } as Recorded;
			this.log.push({ event, ...item, live: false });
		}
		this.#feed.notify();
		return seq;
	}

	/** Sends a live event to the readers present, under the log's current length as its seq. */
	publish(body: Live, item?: string): void {
		const event = { ...body, seq: this.#last } as SessionEvent;
		this.log.push({ event, ...(item === undefined ? {} : { item }), live: true });
		this.#feed.notify();
	}

	setStatus(status: SessionStatus, item?: string): void {
		this.status = status;
		this.publish({ type: "status", status }, item);
	}

	send(input: Json, options: SendOptions = {}): Receipt {
		const key = options.key ?? crypto.randomUUID();
		const delivery = options.delivery ?? "queue";
		const known = this.#admitted.get(key);
		if (known) return { id: known.item.id, key, delivery: known.item.delivery, duplicate: true };

		let settle: (value: Json) => void = () => undefined;
		const result = new Promise<Json>((done) => {
			settle = done;
		});
		const id = `${this.id}/item-${this.#admitted.size + 1}`;
		const item: Item = {
			id,
			key,
			from: "person",
			at: at(),
			status: "pending",
			kind: "input",
			delivery,
			input,
			transport: "wire",
		};
		const admitted = { item, result, settle };
		this.#admitted.set(key, admitted);
		this.record("inbox.input", input, { key }, () => [{ type: "inbox", item: { ...item } }]);
		this.#queue.push(admitted);
		this.#next();
		return { id, key, delivery, duplicate: false };
	}

	admitted(key: string): Admitted | undefined {
		return this.#admitted.get(key);
	}

	inbox(): InboxItem[] {
		return [...this.#admitted.values()].map(({ item }) => ({ ...item }));
	}

	withdraw(key: string): "withdrawn" | "already-consumed" {
		const admitted = this.#admitted.get(key);
		if (admitted === undefined || admitted.item.status !== "pending") return "already-consumed";
		admitted.item.status = "withdrawn";
		this.#queue.splice(this.#queue.indexOf(admitted), 1);
		this.record("inbox.withdraw", id(admitted), { key: `withdraw/${id(admitted)}` }, () => [
			{ type: "inbox", item: { ...admitted.item } },
		]);
		return "withdrawn";
	}

	abort(key?: string): void {
		if (key === undefined || this.#running?.item === this.#admitted.get(key)?.item.id)
			this.#running?.abort.abort();
	}

	complete(wait: string, value: Json): CompleteOutcome {
		const open = this.waits.get(wait);
		if (open === undefined) return this.#answered.has(wait) ? "already-completed" : "no-such-wait";
		this.waits.delete(wait);
		this.#answered.add(wait);
		const { item } = open;
		const { id, key } = open.info;
		this.record("call.done", value, { key: `${item}/wait/${key}/done`, item, run: item }, () => [
			{ type: "wait-closed", waits: [{ id, key, reason: "answered" }] },
		]);
		open.answer(value);
		return "completed";
	}

	compact(options: { readonly key?: string } = {}): CompactResult {
		const known = options.key === undefined ? undefined : this.#compactions.get(options.key);
		if (known) return known;
		const result: CompactResult = { status: "nothing-to-compact" };
		if (options.key !== undefined) this.#compactions.set(options.key, result);
		return result;
	}

	/**
	 * The recorded log after the cursor `after`, then what follows, live events from now on, until
	 * `signal` aborts; `item` keeps one run's events, from its start, and ends with it. A bad cursor
	 * throws before the caller iterates, as the kernel's does.
	 */
	events(options: EventsOptions & { readonly item?: string }): AsyncGenerator<SessionEvent> {
		if (options.after !== undefined) checkCursor(options.after, this.lastSeq);
		const { item: _item, ...visible } = options;
		return this.#read(options, checkedEvents(visible));
	}

	async *#read(
		options: EventsOptions & { readonly item?: string },
		filter: ReturnType<typeof checkedEvents>,
	): AsyncGenerator<SessionEvent> {
		this.readers += 1;
		this.#feed.notify();
		try {
			yield* this.#follow(options, filter);
		} finally {
			this.readers -= 1;
		}
	}

	async *#follow(
		options: EventsOptions & { readonly item?: string },
		{ types, live }: ReturnType<typeof checkedEvents>,
	): AsyncGenerator<SessionEvent> {
		const { signal, item, after } = options;
		// Live events reach only readers present when they are sent.
		const joined = this.log.length;
		const resumed = (event: SessionEvent) =>
			after === undefined || ("cursor" in event && event.cursor > after);
		let position = item === undefined ? 0 : this.log.findIndex((logged) => logged.item === item);
		if (position < 0) position = this.log.length;
		let caughtUp = item !== undefined;
		while (signal?.aborted !== true) {
			const logged = this.log[position];
			if (logged !== undefined) {
				position += 1;
				const shown = logged.live ? position > joined : resumed(logged.event);
				const wanted = types === undefined || types.has(logged.event.type);
				if (shown && wanted && (item === undefined || logged.item === item)) yield logged.event;
				continue;
			}
			if (!caughtUp) {
				caughtUp = true;
				yield this.#caughtUp(live && (types === undefined || types.has("status")));
				if (!live) return;
				continue;
			}
			if (item !== undefined && this.#ended(item)) return;
			await this.#feed.next(signal);
		}
	}

	/** `caught-up` with the cursor of the log's last recorded event as its `head`. */
	#caughtUp(withStatus: boolean): SessionEvent {
		const head = this.log.findLast((logged) => !logged.live)?.event;
		return {
			seq: this.lastSeq,
			type: "caught-up",
			...(withStatus && { current: { status: this.status } }),
			...(head !== undefined && "cursor" in head ? { head: head.cursor } : {}),
		};
	}

	#ended(item: string): boolean {
		const admitted = [...this.#admitted.values()].find((entry) => entry.item.id === item);
		return admitted?.item.status !== "pending" && this.#running?.item !== item;
	}

	#next(): void {
		if (this.#running !== undefined) return;
		const admitted = this.#queue.shift();
		if (admitted === undefined) return;
		const { item } = admitted;
		const abort = new AbortController();
		this.#running = { item: item.id, abort };
		item.status = "consumed";
		this.record("inbox.consume", item.id, { key: `consume/${item.id}`, item: item.id }, () => [
			{ type: "inbox", item: { ...item } },
		]);
		this.setStatus("running", item.id);
		this.#body(this.#run(item, abort.signal)).then(
			(output) => this.#end(admitted, output),
			(error: unknown) => this.#end(admitted, { failure: String(error) }),
		);
	}

	#end(admitted: Admitted, output: Json): void {
		this.#running = undefined;
		const item = admitted.item.id;
		const left = [...this.waits.values()].filter((open) => open.item === item);
		// As the kernel's run end cancels the waits its run left open, in the append before `run.end`.
		const reason = "The run ended before an answer came.";
		for (const { info } of left) {
			const { id, key } = info;
			this.waits.delete(id);
			this.record(
				"call.cancelled",
				{ reason },
				{ key: `${item}/wait/${key}/done`, item, run: item },
				() => [{ type: "wait-closed", waits: [{ id, key, reason: "cancelled" }] }],
			);
		}
		this.record("run.end", item, { key: `${item}/end`, item, run: item }, () => []);
		this.setStatus("idle", admitted.item.id);
		admitted.settle(output);
		this.#next();
	}

	#run(item: Item, signal: AbortSignal): FakeRun {
		let streaming = false;
		return {
			session: this.id,
			item: item.id,
			input: item.input,
			signal,
			// As the agent Session streams: one callback Call, each batch sent live, then recorded as a
			// partial of it, so `streamedText` reads it whenever a reader subscribed.
			text: (text) => {
				const own = { item: item.id, run: item.id };
				const local = "model/0/0";
				const key = `${item.id}/${local}`;
				const place = { id: key, key, run: item.id, local, reportsTo: item.id };
				if (!streaming)
					this.record("call.intent", { kind: "callback" }, { ...own, key: `${key}/intent` }, () => [
						{ type: "call", call: { ...place, kind: "callback", status: "running" } },
					]);
				streaming = true;
				this.publish(
					{ type: "text", step: 0, attempt: 0, stream: 0, text, item: item.id, call: local },
					item.id,
				);
				this.record("partial", { call: local, stream: 0, text, fence: 1, item: item.id }, own);
			},
			wait: (key, options) =>
				new Promise<Json>((answer) => {
					this.record(
						"run.waiting",
						key,
						{ key: `${item.id}/wait/${key}`, item: item.id, run: item.id },
						(seq) => {
							const wait: WaitInfo = {
								id: waitId(this.id, seq),
								key,
								session: this.id,
								...(options.title === undefined ? {} : { title: options.title }),
								schema: options.schema,
								since: at(),
							};
							this.waits.set(wait.id, {
								info: wait,
								item: item.id,
								answer: (value) => {
									this.setStatus("running", item.id);
									answer(value);
								},
							});
							return [{ type: "wait", wait }];
						},
					);
					this.setStatus("waiting", item.id);
				}),
		};
	}

	/**
	 * A watch of a fold the backend serves: without `after`, the fold of every recorded event as a
	 * snapshot, then the events after it. Nothing is kept between watches.
	 */
	async *watch(
		folds: readonly SessionFold<unknown>[],
		options: WatchOptions,
	): AsyncGenerator<WatchItem> {
		const fold = served(folds, options);
		const types = fold.types;
		let after = options.after;
		if (after === undefined) {
			const snapshot = (await this.folded(fold)).snapshot();
			after = snapshot.after;
			yield { snapshot };
		}
		const events = this.events({
			...(after === undefined ? {} : { after }),
			...(types ? { types } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		});
		for await (const event of events) yield { event };
	}

	/** A page of a fold the backend serves, from the fold of every recorded event. */
	async page(folds: readonly SessionFold<unknown>[], options: PageOptions): Promise<FoldPage> {
		const fold = served(folds, options);
		const page = (await this.folded(fold)).page(options.before, options.bytes ?? 2 ** 20);
		if (page === undefined) throw new UnknownUnitError(fold.name, options.before);
		return page;
	}

	/** `fold`'s folder of every recorded event. */
	private folded(fold: SessionFold<unknown>) {
		return foldAll(
			fold,
			this.events({ live: false, ...(fold.types ? { types: fold.types } : {}) }),
		);
	}

	/**
	 * The Calls matching every field of `query`, newest first, each as its latest `call` event gives
	 * it, as the kernel's `calls` reads them.
	 */
	calls({ id, status, kind }: CallsQuery = {}): CallRecord[] {
		const latest = new Map<string, CallRecord>();
		for (const { event } of this.log)
			if (event.type === "call") latest.set(event.call.id, event.call);
		return [...latest.values()]
			.filter(
				(call) =>
					(id === undefined || call.id === id) &&
					(status === undefined || call.status === status) &&
					(kind === undefined || call.kind === kind),
			)
			.reverse();
	}

	/** A handle over this record: a view whose close ends its own streams only. */
	handle(backend: {
		folds(): readonly SessionFold<unknown>[];
		children(id: string): SessionInfo[];
		info(record: FakeSession): SessionInfo;
		fork(
			source: FakeSession,
			options: { readonly atSeq?: number; readonly id?: string },
		): Session<Json, Json>;
	}): Session<Json, Json> {
		const views = new AbortController();
		const scoped = (signal?: AbortSignal) =>
			signal ? AbortSignal.any([signal, views.signal]) : views.signal;
		const submission = (key: string): Submission<Json> => ({
			key,
			accepted: async () => {
				const admitted = this.#admitted.get(key);
				if (admitted === undefined) throw new Error(`No item with key ${key}.`);
				return { id: admitted.item.id, key, delivery: admitted.item.delivery, duplicate: true };
			},
			result: async () => {
				const admitted = this.#admitted.get(key);
				if (admitted === undefined) throw new Error(`No item with key ${key}.`);
				return admitted.result;
			},
			events: (options) => {
				const item = this.#admitted.get(key)?.item.id ?? "";
				return this.events({ signal: scoped(options?.signal), item });
			},
			withdraw: async () => this.withdraw(key),
			abort: async () => this.abort(key),
		});
		return {
			id: this.id,
			info: async () => backend.info(this),
			send: (input, options) => {
				const receipt = this.send(input, options);
				return { ...submission(receipt.key), accepted: async () => receipt };
			},
			submission,
			inbox: async () => this.inbox(),
			waits: async () => [...this.waits.values()].map(({ info }) => info),
			complete: async (wait, value) => this.complete(wait, value),
			children: async () => backend.children(this.id),
			history: async (range = {}) =>
				this.log
					.flatMap(({ event }) => (event.type === "entry" ? [event.entry] : []))
					.filter((entry) => entry.seq > (range.after ?? 0))
					.slice(0, range.limit),
			events: (options = {}) => this.events({ ...options, signal: scoped(options.signal) }),
			watch: (options) =>
				this.watch(backend.folds(), { ...options, signal: scoped(options.signal) }),
			page: (options) => this.page(backend.folds(), options),
			// A fake backend resolves no selection.
			running: async () => undefined,
			calls: async (query) => this.calls(query),
			cancelCall: async () => "no-such-call",
			stop: async () => this.abort(),
			resolve: async () => "no-such-call",
			recover: async (action) => {
				if (this.status !== "held" && !(action === "cancel" && this.status === "waiting"))
					return { status: "no-run" };
				this.setStatus("idle");
				return { status: action === "resume" ? "resumed" : "cancelled" };
			},
			compact: async (options?: { readonly key?: string }) => this.compact(options),
			fork: async (options = {}) => backend.fork(this, options),
			abort: async () => this.abort(),
			close: async () => views.abort(),
		};
	}
}

function id(admitted: Admitted): string {
	return admitted.item.id;
}
