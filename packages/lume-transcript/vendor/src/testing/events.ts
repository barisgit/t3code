import type { Failure, Json, JsonObject, ToolResultMedia } from "@repo/data";
import {
	AGENT_CONTEXT_EDIT,
	AGENT_DELIVERY,
	AGENT_OWNER,
	AGENT_STEER,
	AGENT_SWITCH,
	type CallKind,
	type CallRecord,
	type CallStatus,
	type Delivery,
	type Entry,
	type InputPresentation,
	NOTICE_KIND,
	NOTICE_OWNER,
	type SessionEvent,
} from "@repo/session-model";

// Event sequences written as the kernel and an agent Session give them: each entry with the events
// derived from it and the cursors the kernel gives, live text batches beside their partials, and
// each Call's record as of the entry. A case builds its sequence with one `EventLog`, so its events
// are data any client can read back. Entry `n` is recorded `n` seconds after `T0`, so a case knows
// every time it expects, and the methods that write an entry a reader times return its time.

/** Each recorded event type's place among one entry's events, as the kernel numbers them. */
const PLACES = { entry: 0, inbox: 1, call: 2, wait: 3, "wait-closed": 5 } as const;

/** When the log's first entry, seq 0, would have been recorded. */
const T0 = Date.UTC(2026, 10, 16, 9);

/** The time the fixture records entry `seq` at. */
export function recordedAt(seq: number): string {
	return new Date(T0 + seq * 1_000).toISOString();
}

type Recorded = Extract<SessionEvent, { readonly cursor: string }>;

/** What the kernel records beside a tool Call's outcome: the model's text and the result's media. */
type Beside = { readonly text?: string; readonly media?: readonly ToolResultMedia[] };

/** The outcome of a tool Call, as the kernel records it. */
export type Settled = Beside &
	(
		| { readonly status: "done"; readonly value: Json }
		| { readonly status: "failed"; readonly failure: Failure }
		| { readonly status: "cancelled" | "unknown" }
	);

/** A Session's log as it is written, and the events a live reader receives from it. */
export class EventLog {
	readonly events: SessionEvent[] = [];
	#seq = 0;
	readonly #calls = new Map<string, CallRecord>();
	readonly #waits = new Map<string, string>();
	readonly #callId: (key: string) => string;

	/**
	 * `callId` gives a Call's id from its key. The kernel uses the key itself; a Session that names
	 * its Calls otherwise shows that no reader takes one for the other.
	 */
	constructor(options: { readonly callId?: (key: string) => string } = {}) {
		this.#callId = options.callId ?? ((key) => key);
	}

	/** An input admitted to the inbox; returns its item id. */
	send(
		input: Json,
		options: {
			readonly key?: string;
			readonly from?: string;
			readonly delivery?: Delivery;
			readonly presentation?: readonly InputPresentation[];
		} = {},
	): string {
		const seq = this.#seq + 1;
		const item = String(seq);
		const { key = `k${item}`, from = "caller", delivery = "queue", presentation } = options;
		this.#entry("inbox.input", { input, delivery }, { key: `input/${key}` }, [
			{
				type: "inbox",
				item: {
					id: item,
					key,
					from,
					at: "",
					status: "pending",
					kind: "input",
					delivery,
					input,
					...(presentation && { presentation }),
					transport: "in-process",
				},
			},
		]);
		return item;
	}

	/** A `compact()` request admitted to the inbox; returns its item id. */
	compact(): string {
		const seq = this.#seq + 1;
		const item = String(seq);
		this.#entry("inbox.compact", null, { key: `compact/k${item}` }, [
			{
				type: "inbox",
				item: {
					id: item,
					key: `k${item}`,
					from: "caller",
					at: "",
					status: "pending",
					kind: "compact",
				},
			},
		]);
		return item;
	}

	/** A late result of the released Call keyed `record` admitted to the inbox; returns its item id. */
	result(record: string): string {
		const seq = this.#seq + 1;
		const item = String(seq);
		const call = this.#calls.get(record);
		this.#entry("inbox.result", { record }, { key: `result/${record}` }, [
			{
				type: "inbox",
				item: {
					id: item,
					key: `result/${record}`,
					from: "kernel",
					at: "",
					status: "pending",
					kind: "result",
					call: call?.local ?? record,
					tool: call?.tool ?? "",
					record,
					result: { value: call?.value ?? null },
				},
			},
		]);
		return item;
	}

	/** A run of `item` starts and consumes its item, in one append; returns when it started. */
	start(item: string): string {
		const at = this.#entry("run.start", item, { key: `${item}/start`, run: item });
		this.consume(item);
		return at;
	}

	/** A late result's run starts, linked to the run `origin` that released `call`, or none found. */
	startLinked(item: string, origin: string | null, call: string): string {
		const at = this.#entry("run.start", item, { key: `${item}/start`, run: item });
		this.#entry("run.link", { item: origin, call }, { key: `${item}/link`, run: item });
		this.consume(item);
		return at;
	}

	/** A run's end and its `output` envelope, written together; returns when it ended. */
	end(item: string, output: Json = { value: { text: "", stop: "end" } }): string {
		const at = this.#entry("run.end", item, { key: `${item}/end`, run: item });
		this.#entry("output", output, { key: `${item}/output`, run: item });
		return at;
	}

	/** A run mark the kernel writes with no key: waiting, yielded, held or resumed. */
	mark(kind: "run.waiting" | "run.yield" | "run.held" | "run.resume", item: string): void {
		this.#entry(kind, item, { run: item });
	}

	consume(item: string): void {
		this.#entry("inbox.consume", item, { key: `consume/${item}` });
	}

	withdraw(item: string): void {
		this.#entry("inbox.withdraw", item, { key: `withdraw/${item}` });
	}

	/**
	 * A callback Call of the run that streams `batches` on stream 0, each sent live and then recorded,
	 * and records their text as its Step, with `step`'s fields (its `meta` and `stop`) when given.
	 */
	step(item: string, call: string, batches: readonly string[], step: JsonObject = {}): void {
		this.stepIntent(item, call);
		for (const text of batches) this.batch(item, call, 0, text);
		this.stepDone(item, call, batches.join(""), 0, step);
	}

	/** A callback Call of the run whose recorded value is `value`, no Step: a compaction's plan. */
	planned(item: string, call: string, value: Json): void {
		this.stepIntent(item, call);
		this.#settle(item, call, { status: "done", value });
	}

	/** A switch the run records with its input (`key` `switch`) or a steer's. */
	switch(item: string, fields: JsonObject, key = "switch"): void {
		this.#entry(AGENT_SWITCH, fields, { key: `${item}/${key}`, run: item, owner: AGENT_OWNER });
	}

	/** The release of a completed, imported Call. */
	toolOutcome(data: Json, owner = "archive"): void {
		this.#entry("tool.outcome", data, { owner });
	}

	/** Presentation metadata recorded independently of a run. */
	inputPresentation(data: Json, owner = "archive"): void {
		this.#entry("input.presentation", data, { owner });
	}

	intent(data: Json): void {
		this.#entry("selection-intent", data, { owner: "host" });
	}

	/** A switch noted outside any run, as a host's `sessions.select` records a choice. */
	noteSwitch(fields: JsonObject): void {
		this.#entry(AGENT_SWITCH, fields, { key: `selection/${this.#seq + 1}`, owner: AGENT_OWNER });
	}

	/**
	 * The delivery of the late result `result` (an item `result()` admitted) that the run of `item`
	 * recorded under `key`: at a boundary, or as a linked run's opening (`input`).
	 */
	delivery(
		item: string,
		result: string,
		key: string,
		of: CallKind = "tool",
		extra: {
			readonly text?: string;
			readonly run?: string;
			readonly record?: string;
			readonly member?: string;
			readonly from?: string;
			readonly outcome?: string;
			/** What deliveries written before `from` named their one member by. */
			readonly memberTitle?: string;
		} = {},
	): void {
		const record = extra.record ?? `result/${result}`;
		const data = {
			v: 1,
			item: result,
			record,
			of,
			...(extra.run === undefined ? {} : { run: extra.run }),
			call: "call-1",
			tool: "count",
			...(extra.member === undefined ? {} : { member: extra.member }),
			...(extra.from === undefined ? {} : { from: extra.from }),
			...(extra.outcome === undefined ? {} : { outcome: extra.outcome }),
			...(extra.memberTitle === undefined ? {} : { memberTitle: extra.memberTitle }),
			text: extra.text ?? "3",
			message: `message-${result}`,
		};
		this.#entry(AGENT_DELIVERY, data, { key: `${item}/${key}`, run: item, owner: AGENT_OWNER });
	}

	/** The steer `steer` a boundary of `item` joined, recorded under `key` before it is consumed. */
	steer(item: string, steer: string, key: string): void {
		const data = {
			v: 1,
			item: steer,
			message: { id: `message-${steer}`, role: "user", content: [] },
		};
		this.#entry(AGENT_STEER, data, { key: `${item}/${key}`, run: item, owner: AGENT_OWNER });
	}

	/** The context edit of a compaction the run recorded, with the `extra` fields it records. */
	compaction(item: string, name: string, extra: JsonObject = {}): void {
		const data = { ...extra, name, replace: [], with: [] };
		this.#entry(AGENT_CONTEXT_EDIT, data, {
			key: `${item}/compaction`,
			run: item,
			owner: AGENT_OWNER,
		});
	}

	/** A notice the host recorded in the run of `item`, version `v`. */
	notice(item: string, text: string, v = 1): void {
		this.#entry(
			NOTICE_KIND,
			{ v, text },
			{ key: `${item}/notice`, run: item, owner: NOTICE_OWNER },
		);
	}

	stepIntent(item: string, call: string, parent?: string): void {
		this.#intent(item, call, { kind: "callback", ...(parent === undefined ? {} : { in: parent }) });
	}

	/** One batch of a stream: sent live, unless `live` is false, then recorded as a partial. */
	batch(item: string, call: string, stream: number, text: string, live = true): void {
		if (live) this.text(item, call, stream, text);
		this.#entry("partial", { call, stream, text, item }, { run: item });
	}

	/**
	 * The callback Call's outcome: a recorded Step of `text`, produced by `stream`, with what a
	 * Session records `beside` it (its `reasoningSpans`).
	 */
	stepDone(
		item: string,
		call: string,
		text: string,
		stream: number | undefined,
		step: JsonObject = {},
		beside: JsonObject = {},
	): void {
		const value = {
			step: { text, responseMessages: [], ...step },
			...(stream === undefined ? {} : { stream }),
			...beside,
		};
		this.#settle(item, call, { status: "done", value });
	}

	/** A live batch of a stream of the callback Call `call`, sent now. */
	text(item: string, call: string, stream: number, text: string): void {
		this.events.push({
			type: "text",
			step: 0,
			attempt: 0,
			stream,
			text,
			call,
			seq: this.#seq,
			item,
		});
	}

	/**
	 * A live reasoning batch of a stream of the callback Call `call`, sent now, of its span `span`
	 * (default 0) that started at `startedAt`, `afterText` once the stream had text; with `endedAt`,
	 * the batch that ends it.
	 */
	reasoning(
		item: string,
		call: string,
		stream: number,
		text: string,
		thought: {
			readonly span?: number;
			readonly startedAt: string;
			readonly afterText?: true;
			readonly endedAt?: string;
		},
	): void {
		const { span = 0, ...times } = thought;
		this.events.push({
			type: "reasoning",
			step: 0,
			attempt: 0,
			stream,
			span,
			text,
			...times,
			call,
			seq: this.#seq,
			item,
		});
	}

	/** A tool Call's intent, as the run makes it; returns when it was recorded. */
	tool(item: string, call: string, tool: string, input: Json = {}): string {
		return this.#intent(item, call, { kind: "tool", tool, input });
	}

	/**
	 * A wait Call the run opens, its intent an entry of kind `wait`, with the `wait` event the
	 * kernel derives from it; returns when it was recorded.
	 */
	wait(item: string, call: string, title?: string, meta?: Json): string {
		const key = `${item}/${call}`;
		const record: CallRecord = {
			id: this.#callId(key),
			key,
			run: item,
			local: call,
			kind: "wait",
			reportsTo: item,
			status: "waiting",
		};
		this.#calls.set(key, record);
		const wait = {
			id: `s#${this.#seq + 1}`,
			key: call,
			session: "s",
			...(title === undefined ? {} : { title }),
			schema: {},
			since: recordedAt(this.#seq + 1),
			...(meta === undefined ? {} : { meta }),
		};
		this.#waits.set(key, wait.id);
		return this.#entry(
			"wait",
			title === undefined ? {} : { title },
			{ key: `${key}/intent`, run: item },
			[
				{ type: "call", call: record },
				{ type: "wait", wait },
			],
		);
	}

	/**
	 * The tool or wait Call's outcome, then the text the model received for it when `settled` has
	 * one; returns when the outcome was recorded.
	 */
	settle(item: string, call: string, settled: Settled): string {
		const at = this.#settle(item, call, settled);
		const { media } = settled;
		if (media !== undefined)
			this.#entry("call.media", { media }, { key: `${item}/${call}/media`, run: item }, [
				{ type: "call", call: this.#update(item, call, { media }) },
			]);
		if (settled.text !== undefined)
			this.#entry(
				"call.model",
				{ text: settled.text },
				{ key: `${item}/${call}/model`, run: item },
				[{ type: "call", call: this.#update(item, call, { text: settled.text }) }],
			);
		return at;
	}

	/** The tool Call released at its deadline: it runs on outside the run. */
	release(item: string, call: string): string {
		return this.#entry("call.released", null, { key: `${item}/${call}/released`, run: item }, [
			{ type: "call", call: this.#update(item, call, { yielded: true }) },
		]);
	}

	/** The released Call recorded detached: nobody waits on it, as on a service. */
	detach(item: string, call: string): string {
		return this.#entry("call.detached", null, { key: `${item}/${call}/detached`, run: item }, [
			{ type: "call", call: this.#update(item, call, { detached: true }) },
		]);
	}

	/**
	 * A `call` event saying the Call moved to `status`, with no entry of its own: what a writer
	 * that broke the Call machine would give a reader.
	 */
	misrecord(item: string, call: string, status: CallStatus): string {
		this.#entry("note", null, { owner: "fixture" }, [
			{ type: "call", call: this.#update(item, call, { status }) },
		]);
		return cursorOf(this.#seq, "call");
	}

	/** The cursor of the latest entry's own event. */
	get cursor(): string {
		return cursorOf(this.#seq, "entry");
	}

	/** The running tool Call's output grew to `bytes`: a live event, with no entry. */
	output(item: string, call: string, bytes: number): void {
		const id = this.#callId(`${item}/${call}`);
		this.events.push({ type: "call-output", seq: this.#seq, item, call: id, bytes });
	}

	status(status: Extract<SessionEvent, { readonly type: "status" }>["status"]): void {
		this.events.push({ type: "status", seq: this.#seq, status });
	}

	#intent(
		item: string,
		call: string,
		data: { kind: string; tool?: string; input?: Json; in?: string },
	): string {
		const key = `${item}/${call}`;
		const record: CallRecord = {
			id: this.#callId(key),
			key,
			run: item,
			local: call,
			kind: data.kind === "tool" ? "tool" : "callback",
			reportsTo: data.in ?? item,
			status: "running",
			...(data.in === undefined ? {} : { in: data.in }),
			...(data.tool === undefined ? {} : { tool: data.tool }),
			...(data.input === undefined ? {} : { input: data.input }),
		};
		this.#calls.set(key, record);
		return this.#entry("call.intent", data, { key: `${key}/intent`, run: item }, [
			{ type: "call", call: record },
		]);
	}

	/** The outcome entry `call.<status>` and the Call's record as it changed. */
	#settle(item: string, call: string, settled: Settled): string {
		let data: Json = null;
		const changes: Partial<CallRecord> = { status: settled.status };
		if (settled.status === "done") {
			data = settled.value;
			Object.assign(changes, { value: settled.value });
		}
		if (settled.status === "failed") {
			data = { failure: settled.failure };
			Object.assign(changes, { failure: settled.failure });
		}
		const derived: DerivedBody[] = [{ type: "call", call: this.#update(item, call, changes) }];
		const id = this.#waits.get(`${item}/${call}`);
		if (id !== undefined) {
			this.#waits.delete(`${item}/${call}`);
			const reasons = {
				done: "answered",
				failed: "ended",
				cancelled: "cancelled",
				unknown: "unknown",
			} as const;
			const reason = reasons[settled.status];
			derived.push({ type: "wait-closed", waits: [{ id, key: call, reason }] });
		}
		return this.#entry(
			`call.${settled.status}`,
			data,
			{ key: `${item}/${call}/done`, run: item },
			derived,
		);
	}

	#update(item: string, call: string, changes: Partial<CallRecord>): CallRecord {
		const key = `${item}/${call}`;
		const record = { ...(this.#calls.get(key) as CallRecord), ...changes };
		this.#calls.set(key, record);
		return record;
	}

	/**
	 * Appends one entry and the events derived from it, each with the kernel's cursor; returns the
	 * time it was recorded.
	 */
	#entry(
		kind: string,
		data: Json,
		options: { readonly key?: string; readonly run?: string; readonly owner?: string },
		derived: readonly DerivedBody[] = [],
	): string {
		this.#seq += 1;
		const seq = this.#seq;
		const { key, run, owner = "kernel" } = options;
		const at = recordedAt(seq);
		const entry: Entry = { seq, v: 1, owner, kind, at, data, ...(key ? { key } : {}) };
		const place = (type: keyof typeof PLACES) => ({ seq, cursor: cursorOf(seq, type) });
		this.events.push({ ...place("entry"), type: "entry", entry, ...(run ? { run } : {}) });
		for (const body of derived) this.events.push({ ...place(body.type), ...body } as Recorded);
		return at;
	}
}

type DerivedBody =
	| Omit<Extract<Recorded, { readonly type: "inbox" }>, "seq" | "cursor">
	| Omit<Extract<Recorded, { readonly type: "call" }>, "seq" | "cursor">
	| Omit<Extract<Recorded, { readonly type: "wait" }>, "seq" | "cursor">
	| Omit<Extract<Recorded, { readonly type: "wait-closed" }>, "seq" | "cursor">;

/** The kernel's cursor: the entry's seq in 16 digits, then its place among the entry's events. */
function cursorOf(seq: number, type: keyof typeof PLACES): string {
	return `${String(seq).padStart(16, "0")}.${String(PLACES[type]).padStart(2, "0")}`;
}
