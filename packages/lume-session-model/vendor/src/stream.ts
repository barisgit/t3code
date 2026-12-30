// A reader's view of a streaming reply. Live `text` events are not recorded, so a reader that
// subscribed late missed the early ones; a Session that streams records every batch as a `partial`
// entry after sending it live, so recorded events always hold the text so far, and live batches
// line up with them by `seq`. This is the one statement of how, for any reader of `events()`, in
// process or over the wire. It never parses a key: it tells a run's records by the `run` the kernel
// puts on each event and a Call by its record's `local` key, the key a live batch and a partial
// name as `call` beside their `stream`, never by how a harness names its Calls.
import type { Json } from "@repo/data";
import { type CallRecord, type CallStatus, isExtensionModelCall } from "./calls/calls";
import type { Entry, SessionEvent } from "./session";

/** One model stream's text as a reader shows it. */
export interface StreamedText {
	/**
	 * `<local>/<stream>`: the local key of the `callback` Call that wrote it, and its stream; or
	 * `<local>` alone for the recorded text of a Step no stream produced.
	 */
	readonly slot: string;
	readonly text: string;
	/** Whether its `callback` Call is recorded (`call.done`). */
	readonly done: boolean;
}

/**
 * The text of each model stream of `item`, from the events a reader received in the order it
 * received them.
 *
 * Between two `run.resume` entries of the item the list is append-only, in the order each entry
 * first had text: a later prefix of the same events gives the earlier list with entries' text
 * extended or finalized and new entries appended, never an entry moved. At a `run.resume` each
 * entry's text becomes what the log holds, so a reader that read on and one that starts there
 * show the same from then on: the entries of the Calls still open at it leave, an entry keeps
 * only its recorded text (its partials, or its recorded Step's), one with none leaves, and the
 * rest take the order in which the log recorded their text.
 *
 * A Session that streams names in each `partial` entry the `callback` Call it writes for (`call`, the
 * Call's `local` key) and the model stream within that Call (`stream`, from 0); its slot is
 * `<call>/<stream>`. A live `text` event names the same Call and stream; one without `call` is
 * never shown live, since which Calls are open when it is sent does not tell its owner, and its
 * text shows once its partial is in. Each slot is one entry here, and two streams are never
 * joined. The run's entries and Calls are the events whose `run` is the item. A Call is known from
 * its `call` events or a partial of it, whichever the reader got first; a reader resuming after a
 * cursor needs no intent.
 *
 * A live `text` event sent at `seq` n (the log's length then) is placed once a recorded event at n
 * or later is in, so it never runs ahead of what was recorded before it, and dropped once a partial
 * of its slot after n is in: that partial is the same batch. A batch placed after its Call is done
 * adds nothing: the Call's outcome and partials hold its text. A `run.resume` of the item at seq r
 * voids every live batch sent before r, of settled and open Calls alike, and the partials of a
 * Call still open at r, which runs again from its start.
 *
 * Once a Call is recorded (its `call` event is `done`) every stream of it is done. When its value
 * is a recorded Step, `{ step, stream? }`, `stream` names the stream that produced the Step and
 * `step.text` (or the recorded assistant message text if that aggregate is empty) becomes that
 * stream's text; without `stream` (a Step a wrap made, cached or recorded)
 * it is an entry of its own in slot `<local>`. Either is appended when the reader saw no batch of its slot
 * and its text is not empty. The other streams keep their own text, and grow by a batch recorded
 * after the outcome. A Call with no batch and no Step text, such as a turn around its invocations
 * or a plan, is not listed. Private extension model Calls are not conversation streams.
 */
export function streamedText(events: readonly SessionEvent[], item: string): StreamedText[] {
	const reader = new StreamedTextReader(item);
	for (const event of events) reader.read(event);
	return [...reader.texts];
}

/**
 * `streamedText` read one event at a time: `texts` after each `read` is `streamedText` of every
 * event read so far, and `read` and `changes` cost per event what does not grow with the events
 * before it. It requires
 * the events of one `events()` stream in the order they arrived, each exactly once: a batch read
 * twice shows twice, and one skipped is missing.
 */
export class StreamedTextReader {
	#reading: Reading;
	#texts: readonly StreamedText[] = [];
	/** The reading's `version` `#texts` was listed at. */
	#listed = -1;

	constructor(item: string) {
		this.#reading = {
			item,
			calls: new Map(),
			streams: new Map(),
			listed: new Set(),
			pending: [],
			due: 0,
			read: 0,
			resumed: 0,
			entries: new Map(),
			changed: new Set(),
			added: [],
			relisted: false,
			version: 0,
		};
	}

	/**
	 * A reader that goes on from what `save` gave, as the reader that saved it would; undefined for
	 * a value `save` did not give.
	 */
	static load(saved: Json): StreamedTextReader | undefined {
		const data = saved as Partial<SavedReading> | null;
		if (data?.v !== SAVED_READING_VERSION || typeof data.item !== "string") return undefined;
		const reader = new StreamedTextReader(data.item);
		reader.#reading = loadReading(data as SavedReading);
		return reader;
	}

	/** Reads one event; returns whether `texts` changed. */
	read(event: SessionEvent): boolean {
		const reading = this.#reading;
		const before = reading.version;
		if (event.type === "text" && event.item === reading.item) reading.pending.push(event);
		if ("cursor" in event) {
			reading.read = Math.max(reading.read, event.seq);
			if (event.type === "entry" && event.run === reading.item) record(reading, event.entry);
			if (event.type === "call" && event.call.run === reading.item)
				recordCall(reading, event.seq, event.call);
		}
		// Live batches arrive in the order they were sent, so the due ones lead.
		while ((reading.pending[reading.due]?.seq ?? Number.POSITIVE_INFINITY) <= reading.read) {
			const due = reading.pending[reading.due];
			reading.due += 1;
			if (due !== undefined) placeLive(reading, due);
		}
		if (reading.due > 0 && reading.due === reading.pending.length) {
			reading.pending.length = 0;
			reading.due = 0;
		}
		return reading.version !== before;
	}

	/**
	 * The text of each model stream of the item, as `streamedText` lists it. An entry stays the
	 * same object until its text or state changes. Listing costs a step per slot, so a
	 * reader that follows every change reads `changes` instead.
	 */
	get texts(): readonly StreamedText[] {
		const reading = this.#reading;
		if (this.#listed === reading.version) return this.#texts;
		this.#texts = [...reading.listed].flatMap((slot) => {
			const text = entryAt(reading, slot);
			return text === undefined ? [] : [text];
		});
		this.#listed = reading.version;
		return this.#texts;
	}

	/** The seq of the run's latest resume this reader read, 0 before any: live batches sent before it are void. */
	get resumed(): number {
		return this.#reading.resumed;
	}

	/**
	 * The entries of `texts` that changed or were listed since the last call, at a cost that grows
	 * with them only: the changed ones first, then the listed ones in their order, each appended to
	 * `texts`. Undefined when a resume listed them again since: `texts` is then read whole. It
	 * serves one owner that follows every change; a second caller sees only what the first left.
	 */
	changes(): readonly StreamedText[] | undefined {
		const reading = this.#reading;
		const { changed, added } = reading;
		const relisted = reading.relisted;
		reading.relisted = false;
		const fresh = new Set(added);
		const slots = [...[...changed].filter((slot) => !fresh.has(slot)), ...added];
		changed.clear();
		added.length = 0;
		if (relisted) return undefined;
		return slots.flatMap((slot) => {
			const text = reading.listed.has(slot) ? entryAt(reading, slot) : undefined;
			return text === undefined ? [] : [text];
		});
	}

	/**
	 * What a reader that goes on from here needs, as JSON (`StreamedTextReader.load`): the Calls
	 * and slots it knows and the live batches not yet placed.
	 */
	save(): Json {
		return saveReading(this.#reading) as unknown as Json;
	}

	/**
	 * Where `slot`'s stream stands in the log: the seq of its first recorded text, a partial's or a
	 * recorded Step's, or until one is in, of its first live batch, which the reader shows after
	 * the entry at that seq. Undefined for a slot `texts` does not list.
	 */
	at(slot: string): number | undefined {
		const reading = this.#reading;
		if (!reading.listed.has(slot)) return undefined;
		const shown = reading.streams.get(slot);
		return shown?.recorded ?? shown?.live;
	}
}

/** The entry `texts` lists for `slot`, the same object until a change touches the slot. */
function entryAt(reading: Reading, slot: string): StreamedText | undefined {
	const kept = reading.entries.get(slot);
	if (kept !== undefined) return kept;
	const text = textAt(reading, slot);
	if (text !== undefined) reading.entries.set(slot, text);
	return text;
}

/** The entry `slot` shows now, or undefined for a slot no stream holds. */
function textAt(reading: Reading, slot: string): StreamedText | undefined {
	const shown = reading.streams.get(slot);
	if (shown === undefined) return undefined;
	const done = reading.calls.get(shown.call)?.done === true;
	return { slot, text: shown.final ?? textOf(shown), done };
}

type LiveText = Extract<SessionEvent, { readonly type: "text" }>;

/** One Call of the item, as far as the reader knows it. */
interface Call {
	/** `false` once its kind is known to be another than `step`. */
	step?: boolean;
	settled?: number;
	done?: boolean;
	/** The slots of its streams. */
	readonly slots: Set<string>;
}

interface Batch {
	readonly seq: number;
	readonly text: string;
	readonly live: boolean;
}

/**
 * What a reader shows in one slot. Its text is its batches in the order they were written:
 * `head`, the text of the batches before the first live one still in, then `tail`. Only a live
 * batch is ever dropped, so the batches before it stay and the tail stays as short as the live
 * batches whose partials are not in yet.
 */
interface Shown {
	/** The key of the Call it belongs to. */
	readonly call: string;
	head: string;
	/** The batches folded into `head`, and the latest seq among them. */
	headCount: number;
	headSeq: number;
	tail: Batch[];
	/** The text of the recorded Step that came from it. */
	final?: string;
	/** The seq of its first recorded text, a partial or a recorded Step's: its place at a resume. */
	recorded?: number;
	/** The seq of its first live batch since the latest resume. */
	live?: number;
}

interface Reading {
	readonly item: string;
	readonly calls: Map<string, Call>;
	/** By slot. */
	readonly streams: Map<string, Shown>;
	/** The slots listed, in the order each first had text. */
	readonly listed: Set<string>;
	/** Live batches not placed yet from `due` on: no recorded event at their `seq` or later is in. */
	readonly pending: LiveText[];
	due: number;
	/** The seq of the latest recorded event in. */
	read: number;
	/** The seq of the latest `run.resume` of the item: every live batch sent before it is void. */
	resumed: number;
	/** Each listed slot's entry as `texts` last showed it; a change to the slot drops it. */
	readonly entries: Map<string, StreamedText>;
	/** The slots whose text or state moved since the last `changes`. */
	readonly changed: Set<string>;
	/** The slots listed since the last `changes`, in order: each is appended to `texts`. */
	readonly added: string[];
	/** The list itself moved since the last `changes`: a slot removed or reordered. */
	relisted: boolean;
	/** Counts the changes to `texts`, so `read` tells whether its event made one. */
	version: number;
}

/** The statuses of a Call that is no longer open. */
const SETTLED: ReadonlySet<CallStatus> = new Set(["done", "failed", "cancelled", "unknown"]);

/**
 * What one of the run's entries tells: a batch, or a resumed run. A kernel record is told by its
 * owner and kind; its Calls are read from their `call` events.
 */
function record(reading: Reading, entry: Entry) {
	if (entry.owner !== "kernel") return;
	if (entry.kind === "run.resume") resume(reading, entry.seq);
	if (entry.kind !== "partial") return;
	const data = entry.data as { readonly call?: unknown; readonly stream?: unknown; text?: unknown };
	const { call, stream } = data;
	if (typeof call !== "string" || typeof stream !== "number" || !Number.isInteger(stream)) return;
	if (isExtensionModelCall(call) || known(reading, call).step === false) return;
	const text = typeof data.text === "string" ? data.text : "";
	// A partial is the entry of the live batches of its slot sent before it.
	const slot = `${call}/${stream}`;
	const shown = shownAt(reading, slot, call);
	const kept = shown.tail.filter((batch) => !batch.live || batch.seq >= entry.seq);
	const twin = recordsItsBatches(shown.tail, kept, text);
	const placed = shown.recorded === undefined;
	shown.tail = kept;
	shown.recorded ??= entry.seq;
	const batch = { seq: entry.seq, text, live: false };
	if (!twin) write(reading, slot, shown, batch);
	else {
		// The slot's text stays as it was, so its entry does too; only its place may move.
		shown.tail.push(batch);
		fold(shown);
		if (placed) moved(reading, slot);
	}
}

/**
 * Whether the live batches a partial drops end the tail and hold its text: the partial records
 * the batches the reader already shows, so the slot's text is as it was.
 */
function recordsItsBatches(tail: readonly Batch[], kept: readonly Batch[], text: string): boolean {
	if (kept.length === tail.length || kept.some((batch, index) => batch !== tail[index]))
		return false;
	return (
		tail
			.slice(kept.length)
			.map((batch) => batch.text)
			.join("") === text
	);
}

/** A `call` event of the run's, derived from the entry at `seq`. */
function recordCall(reading: Reading, seq: number, record: CallRecord) {
	const { local } = record;
	if (isExtensionModelCall(local)) return;
	known(reading, local).step = record.kind === "callback";
	if (SETTLED.has(record.status))
		settle(reading, local, seq, record.status === "done", record.value);
}

/**
 * Leaves each slot the text the log holds, as a reader starting at `seq` reads it: live batches
 * are void, the Calls still open run again from their start, and the slots with recorded text
 * keep it in the order the log recorded it.
 */
function resume(reading: Reading, seq: number) {
	reading.resumed = seq;
	for (const [slot, shown] of reading.streams) {
		shown.tail = shown.tail.filter((batch) => !batch.live);
		delete shown.live;
		fold(shown);
		touch(reading, slot);
		if (reading.calls.get(shown.call)?.settled === undefined) reading.streams.delete(slot);
	}
	const kept = [...reading.listed].flatMap((slot) => {
		const recorded = reading.streams.get(slot)?.recorded;
		return recorded === undefined ? [] : [{ slot, recorded }];
	});
	reading.listed.clear();
	for (const { slot } of kept.sort((a, b) => a.recorded - b.recorded)) reading.listed.add(slot);
	reading.relisted = true;
	reading.changed.clear();
	reading.added.length = 0;
	touch(reading);
}

/**
 * Adds a due live batch to the slot it names, unless it is void, its entry is in, or its Call is
 * done, whose outcome and partials hold its text.
 */
function placeLive(reading: Reading, batch: LiveText) {
	const { call: key } = batch;
	if (key === undefined || isExtensionModelCall(key) || batch.seq < reading.resumed) return;
	const call = reading.calls.get(key);
	if (call?.step === false || call?.done === true) return;
	const slot = `${key}/${batch.stream}`;
	const shown = shownAt(reading, slot, key);
	if (shown.headSeq > batch.seq || shown.tail.some((each) => each.seq > batch.seq)) return;
	shown.live ??= batch.seq;
	write(reading, slot, shown, { seq: batch.seq, text: batch.text, live: true });
}

/** Records a Call's outcome the first time it is told, and a recorded Step's text in its slot. */
function settle(reading: Reading, key: string, seq: number, done: boolean, value: unknown) {
	const call = known(reading, key);
	if (call.settled !== undefined) return;
	call.settled = seq;
	if (!done) return;
	call.done = true;
	for (const each of call.slots) touch(reading, each);
	const step = recordedStep(value);
	if (step === undefined) return;
	const slot = step.stream === undefined ? key : `${key}/${step.stream}`;
	const shown = shownAt(reading, slot, key);
	shown.final = step.text;
	touch(reading, slot);
	if (step.text !== "") shown.recorded ??= seq;
	if (step.text !== "" || shown.headCount + shown.tail.length > 0) list(reading, slot);
}

/** The Call under `key`, known from now on when it was not yet. */
function known(reading: Reading, key: string): Call {
	const call = reading.calls.get(key) ?? { slots: new Set<string>() };
	reading.calls.set(key, call);
	return call;
}

function shownAt(reading: Reading, slot: string, call: string): Shown {
	const found = reading.streams.get(slot) ?? {
		call,
		head: "",
		headCount: 0,
		headSeq: Number.NEGATIVE_INFINITY,
		tail: [],
	};
	reading.streams.set(slot, found);
	known(reading, call).slots.add(slot);
	return found;
}

/** Adds a batch to a slot; a slot is listed from its first batch on, and keeps its place. */
function write(reading: Reading, slot: string, shown: Shown, batch: Batch) {
	shown.tail.push(batch);
	fold(shown);
	touch(reading, slot);
	list(reading, slot);
}

function list(reading: Reading, slot: string) {
	if (reading.listed.has(slot)) return;
	reading.listed.add(slot);
	reading.added.push(slot);
	touch(reading);
}

/** Moves the recorded batches that lead the tail into the head: no later event drops them. */
function fold(shown: Shown) {
	let kept = 0;
	while (kept < shown.tail.length && shown.tail[kept]?.live === false) {
		const batch = shown.tail[kept] as Batch;
		shown.head += batch.text;
		shown.headCount += 1;
		shown.headSeq = Math.max(shown.headSeq, batch.seq);
		kept += 1;
	}
	if (kept > 0) shown.tail = shown.tail.slice(kept);
}

/** Notes that `slot`'s place moved while its entry stayed as it was. */
function moved(reading: Reading, slot: string) {
	reading.changed.add(slot);
	reading.version += 1;
}

/** Notes a change to `texts`: of `slot`, or of the list. */
function touch(reading: Reading, slot?: string) {
	if (slot !== undefined) {
		reading.changed.add(slot);
		reading.entries.delete(slot);
	}
	reading.version += 1;
}

function textOf(shown: Shown): string {
	return shown.tail.length === 0
		? shown.head
		: shown.head + shown.tail.map((batch) => batch.text).join("");
}

/**
 * A recorded Step's text and the stream that produced it, when `value` is a recorded Step:
 * `{ step, stream? }`, `step` with a string `text` and a `responseMessages` list.
 */
function recordedStep(value: unknown): { readonly text: string; stream?: number } | undefined {
	const recorded = value as { step?: unknown; stream?: unknown } | null;
	const step = recorded?.step as { text?: unknown; responseMessages?: unknown } | null | undefined;
	if (typeof step?.text !== "string" || !Array.isArray(step.responseMessages)) return undefined;
	const { stream } = recorded ?? {};
	const text = step.text === "" ? assistantText(step.responseMessages) : step.text;
	return typeof stream === "number" && Number.isSafeInteger(stream) && stream >= 0
		? { text, stream }
		: { text };
}

function assistantText(messages: readonly unknown[]): string {
	let text = "";
	for (const entry of messages) {
		const message = entry as { readonly role?: unknown; readonly content?: unknown } | null;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const content of message.content as readonly unknown[]) {
			const part = content as { readonly type?: unknown; readonly text?: unknown } | null;
			if (part?.type === "text" && typeof part.text === "string") text += part.text;
		}
	}
	return text;
}

/** The version of a saved reading: a value of another is not loaded. */
const SAVED_READING_VERSION = 2;

/**
 * A reading as JSON. `headSeq` is null before the head holds a batch; `pending` keeps only the
 * live batches not yet placed. What `texts` last showed is not kept: a loaded reader lists again.
 */
export interface SavedReading {
	readonly v: typeof SAVED_READING_VERSION;
	readonly item: string;
	readonly calls: readonly (readonly [string, SavedCall])[];
	readonly streams: readonly (readonly [string, SavedShown])[];
	readonly listed: readonly string[];
	readonly pending: readonly LiveText[];
	readonly read: number;
	readonly resumed: number;
}

type SavedCall = Omit<Call, "slots"> & { readonly slots: readonly string[] };
type SavedShown = Omit<Shown, "headSeq"> & { readonly headSeq: number | null };

function saveReading(reading: Reading): SavedReading {
	return {
		v: SAVED_READING_VERSION,
		item: reading.item,
		calls: [...reading.calls].map(([key, call]) => [key, { ...call, slots: [...call.slots] }]),
		streams: [...reading.streams].map(([slot, shown]) => [
			slot,
			{
				...shown,
				tail: [...shown.tail],
				headSeq: Number.isFinite(shown.headSeq) ? shown.headSeq : null,
			},
		]),
		listed: [...reading.listed],
		pending: reading.pending.slice(reading.due),
		read: reading.read,
		resumed: reading.resumed,
	};
}

function loadReading(saved: SavedReading): Reading {
	return {
		item: saved.item,
		calls: new Map(
			saved.calls.map(([key, call]) => [key, { ...call, slots: new Set(call.slots) }]),
		),
		streams: new Map(
			saved.streams.map(([slot, shown]) => [
				slot,
				{ ...shown, tail: [...shown.tail], headSeq: shown.headSeq ?? Number.NEGATIVE_INFINITY },
			]),
		),
		listed: new Set(saved.listed),
		pending: [...saved.pending],
		due: 0,
		read: saved.read,
		resumed: saved.resumed,
		entries: new Map(),
		changed: new Set(),
		added: [],
		relisted: true,
		version: 0,
	};
}
