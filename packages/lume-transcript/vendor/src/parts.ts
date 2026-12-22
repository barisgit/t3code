import type { StreamedText, StreamedTextReader } from "@repo/session-model";
import { partBytes } from "./bound";
import { PersistentList } from "./list";
import type { AssistantPart, PartRecord, RunRecord, Shown, TextRecord } from "./state";
import type { TextPart, TurnPart } from "./view-types";

// A run's parts as a turn shows them: its texts in the order its reader lists them, and its
// records (tool Calls, joined steers), already in log order, merged in by their seq. A text's first
// live batch follows the entry at its seq, so a record at the same seq goes first. A change that
// leaves every other part where it stands replaces or appends one part of the persistent list; one
// that would move parts (a resume listing the texts again, a text placed past a record it stood
// before) merges them again, which a reader that keeps up with the log never meets between resumes.

export function emptyShown(): Shown {
	return {
		parts: PersistentList.empty(),
		recordAt: [],
		textAt: [],
		lastTextAt: Number.NEGATIVE_INFINITY,
		lastTextFrom: 0,
	};
}

/** Adds a record to the run: after its parts when it comes after every text. */
export function addRecord(run: RunRecord, record: PartRecord): void {
	run.byId.set(record.part.id, run.records.length);
	run.records.push(record);
	run.bytes += partBytes(record.part);
	const { shown } = run;
	if (record.seq > shown.lastTextAt) {
		shown.recordAt.push(shown.parts.length);
		shown.parts = shown.parts.push(record.part);
	} else if (record.seq !== shown.lastTextAt || !insertBeforeTextTail(run, record)) merge(run);
}

/** Equal-entry records precede text; move only its trailing suffix, keeping the prior list shared. */
function insertBeforeTextTail(run: RunRecord, record: PartRecord): boolean {
	const { shown, texts } = run;
	const from = shown.lastTextFrom;
	const start = shown.textAt[from];
	// Reader order need not sort positions. The first maximum must begin a text-only suffix.
	if (start === undefined || (shown.recordAt.at(-1) ?? -1) >= start) return false;
	trimParts(shown, start);
	shown.recordAt.push(shown.parts.length);
	shown.parts = shown.parts.push(record.part);
	for (let index = from; index < texts.length; index += 1) {
		shown.textAt[index] = shown.parts.length;
		appendParts(shown, (texts[index] as TextRecord).parts);
	}
	return true;
}

/** Replace a provisional text with the completed response at its original anchor. */
export function settleText(
	run: RunRecord,
	slot: string,
	seq: number,
	parts: readonly AssistantPart[],
): boolean {
	const hadSlot = run.slots.has(slot);
	if (!hadSlot) {
		// A recorded Step can supply message text even when it emitted no aggregate text.
		const text = parts.find((part) => part.kind === "text");
		if (text === undefined) return false;
		placeText(run, { slot, text: text.text, done: true }, seq);
	}
	const index = run.slots.get(slot);
	if (index === undefined) return false;
	const before = run.texts[index];
	const start = run.shown.textAt[index];
	if (before === undefined || start === undefined || before.settled) return false;
	const previous = before.parts[0];
	const final = run.phase.state === "ended";
	const kept = parts.map((part) => {
		if (part.kind !== "text") return part;
		if (part.id === previous.id && part.text === previous.text && !previous.streaming)
			return previous;
		return final ? { ...part, final } : part;
	});
	if (hadSlot && kept.length === 1 && kept[0] === previous) return false;
	if (final) {
		run.bytes -= partBytes(previous);
		for (const part of kept) run.bytes += partBytes(part);
	}
	run.texts[index] = { slot, at: before.at, parts: kept, settled: true };
	indexAssistant(run, slot, kept);
	const { shown } = run;
	if (kept.length === 1) shown.parts = shown.parts.with(start, kept[0] as AssistantPart);
	else replaceTextWithParts(shown, start, kept);
	return true;
}

/** Keep the prefix shared; only later slots or records in this response's run can shift. */
function replaceTextWithParts(shown: Shown, start: number, parts: readonly AssistantPart[]): void {
	const suffix = shown.parts;
	trimParts(shown, start);
	appendParts(shown, parts);
	for (const part of suffix.slice(start + 1)) shown.parts = shown.parts.push(part);
	shiftAfter(shown.textAt, start, parts.length - 1);
	shiftAfter(shown.recordAt, start, parts.length - 1);
}

export function indexAssistant(
	run: RunRecord,
	slot: string,
	parts: readonly AssistantPart[],
): void {
	for (const [offset, part] of parts.entries()) run.assistantParts.set(part.id, { slot, offset });
}

function trimParts(shown: Shown, length: number): void {
	while (shown.parts.length > length) shown.parts = shown.parts.pop();
}

function appendParts(shown: Shown, parts: readonly TurnPart[]): void {
	for (const part of parts) shown.parts = shown.parts.push(part);
}

function shiftAfter(indices: number[], start: number, by: number): void {
	if (by === 0) return;
	for (let i = indices.length - 1; i >= 0; i -= 1) {
		const at = indices[i] as number;
		if (at <= start) break;
		indices[i] = at + by;
	}
}

export function replaceRecord(run: RunRecord, index: number, part: PartRecord["part"]): void {
	const record = run.records[index];
	const at = run.shown.recordAt[index];
	if (record === undefined || at === undefined) return;
	const before = partBytes(record.part);
	run.bytes += partBytes(part, record.part) - before;
	run.records[index] = { seq: record.seq, part };
	run.shown.parts = run.shown.parts.with(at, part);
}

/** Takes what the run's reader changed into its texts; returns whether a part changed. */
export function takeTexts(run: RunRecord, reader: StreamedTextReader): boolean {
	const changes = reader.changes();
	if (changes === undefined) {
		relist(run, reader);
		return true;
	}
	let changed = false;
	for (const text of changes)
		changed = placeText(run, text, reader.at(text.slot) ?? Number.POSITIVE_INFINITY) || changed;
	return changed;
}

/**
 * Marks the run's texts final: it has ended, so no batch extends them, and its bytes count them
 * from now on.
 */
export function endTexts(run: RunRecord): void {
	const { shown } = run;
	run.texts.forEach((text, index) => {
		const at = shown.textAt[index] as number;
		const finish = (part: TextPart, offset: number): TextPart => {
			const final = { ...part, final: true };
			shown.parts = shown.parts.with(at + offset, final);
			return final;
		};
		const ended: TextRecord = text.settled
			? {
					...text,
					parts: text.parts.map((part, offset) =>
						part.kind === "text" ? finish(part, offset) : part,
					),
				}
			: { ...text, parts: [finish(text.parts[0], 0)] };
		for (const part of ended.parts) run.bytes += partBytes(part);
		run.texts[index] = ended;
	});
}

/** Which text slot owns this part, including individual parts of a settled response. */
export function textSource(run: RunRecord, id: string) {
	const settled = run.assistantParts.get(id);
	const slot =
		settled?.slot ?? (id.startsWith(`${run.item}:`) ? id.slice(run.item.length + 1) : undefined);
	const index = slot === undefined ? undefined : run.slots.get(slot);
	return index === undefined ? undefined : { index, offset: settled?.offset ?? 0 };
}

/** Where the part `id` stands in the run's parts, read through its record or text slot alone. */
export function shownIndex(run: RunRecord, id: string): number | undefined {
	const record = run.byId.get(id);
	if (record !== undefined) return run.shown.recordAt[record];
	const text = textSource(run, id);
	if (text === undefined) return undefined;
	const at = run.shown.textAt[text.index];
	return at !== undefined && run.shown.parts.at(at + text.offset)?.id === id
		? at + text.offset
		: undefined;
}

/** The part of `text`, a stream of the run of `item`. */
export function textPart(item: string, text: StreamedText, final: boolean): TextPart {
	return {
		kind: "text",
		id: `${item}:${text.slot}`,
		text: text.text,
		streaming: !text.done,
		final,
	};
}

/** Merges the run's records and texts into its parts afresh, keeping each part object. */
export function merge(run: RunRecord): void {
	const { records, texts } = run;
	const items: TurnPart[] = [];
	const recordAt: number[] = [];
	const textAt: number[] = [];
	let cut = 0;
	const through = (next: number) => {
		for (; cut < next; cut += 1) {
			recordAt[cut] = items.length;
			items.push((records[cut] as PartRecord).part);
		}
	};
	texts.forEach((text, index) => {
		through(recordsThrough(run, text.at));
		textAt[index] = items.length;
		for (const part of text.parts) items.push(part);
	});
	through(records.length);
	run.shown = {
		parts: PersistentList.from(items),
		recordAt,
		textAt,
		lastTextAt: Number.NEGATIVE_INFINITY,
		lastTextFrom: 0,
	};
	for (const [index, text] of texts.entries()) lastText(run.shown, index, text.at);
}

/** The reader's whole list as the run's texts, keeping the parts whose text and state stayed. */
function relist(run: RunRecord, reader: StreamedTextReader): void {
	const before = new Map(run.texts.map((text) => [text.slot, text]));
	run.texts.length = 0;
	run.slots.clear();
	for (const text of readTexts(run.item, reader, before)) {
		run.slots.set(text.slot, run.texts.length);
		run.texts.push(text);
	}
	merge(run);
}

/** Re-list the reader's slots after a resume or load, keeping their settled presentation. */
export function readTexts(
	item: string,
	reader: StreamedTextReader,
	before: ReadonlyMap<string, TextRecord>,
): TextRecord[] {
	return reader.texts.map((text): TextRecord => {
		const at = reader.at(text.slot) ?? Number.POSITIVE_INFINITY;
		const kept = before.get(text.slot);
		if (kept?.settled) return at === kept.at ? kept : { ...kept, at };
		return {
			slot: text.slot,
			at,
			parts: [
				kept !== undefined && sameText(kept.parts[0], text)
					? kept.parts[0]
					: textPart(item, text, false),
			],
		};
	});
}

/**
 * Places a text the reader listed or changed: a new one after the parts when no record comes
 * after it, a changed one where it stands when no record lies between its old place and its new.
 * Places only grow between resumes, so `lastTextAt` stays the latest.
 */
function placeText(run: RunRecord, text: StreamedText, at: number): boolean {
	const { shown } = run;
	const index = run.slots.get(text.slot);
	if (index === undefined) {
		const part = textPart(run.item, text, run.phase.state === "ended");
		const record: TextRecord = { slot: text.slot, at, parts: [part] };
		if (part.final) run.bytes += partBytes(part);
		run.slots.set(text.slot, run.texts.length);
		run.texts.push(record);
		const lastRecordAt = run.records.at(-1)?.seq ?? Number.NEGATIVE_INFINITY;
		if (Math.max(shown.lastTextAt, at) < lastRecordAt) merge(run);
		else {
			shown.textAt.push(shown.parts.length);
			appendParts(shown, record.parts);
			lastText(shown, run.texts.length - 1, at);
		}
		return true;
	}
	const before = run.texts[index] as TextRecord;
	if (before.settled) {
		if (at === before.at) return false;
		run.texts[index] = { ...before, at };
		return moveText(run, index, before.at, at);
	}
	const previous = before.parts[0];
	const part = sameText(previous, text) ? previous : textPart(run.item, text, false);
	if (part === previous && at === before.at) return false;
	run.texts[index] = { slot: text.slot, at, parts: [part] };
	if (moveText(run, index, before.at, at)) return true;
	if (part === previous) return false;
	shown.parts = shown.parts.with(shown.textAt[index] as number, part);
	return true;
}

function moveText(run: RunRecord, index: number, before: number, at: number): boolean {
	if (at < before || recordsThrough(run, before) !== recordsThrough(run, at)) {
		merge(run);
		return true;
	}
	lastText(run.shown, index, at);
	return false;
}

/** Keep the earliest maximum in reader order; text positions may move past later-listed texts. */
function lastText(shown: Shown, index: number, at: number): void {
	if (at > shown.lastTextAt) {
		shown.lastTextAt = at;
		shown.lastTextFrom = index;
	} else if (at === shown.lastTextAt) shown.lastTextFrom = Math.min(shown.lastTextFrom, index);
}

function sameText(part: TextPart, text: StreamedText): boolean {
	return part.text === text.text && part.streaming === !text.done;
}

/** How many of the run's records, ascending by seq, are at or before `at`. */
function recordsThrough(run: RunRecord, at: number): number {
	let low = 0;
	let high = run.records.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((run.records[middle]?.seq ?? 0) <= at) low = middle + 1;
		else high = middle;
	}
	return low;
}
