import type { Cost, Json, JsonObject } from "@repo/data";
import type { Degraded } from "@repo/fold";
import {
	type CompactResult,
	type Selection,
	type SessionStatus,
	StreamedTextReader,
} from "@repo/session-model";
import type { InputPhase, RunPhase } from "./machines";
import { emptyShown, indexAssistant, merge, readTexts, textSource } from "./parts";
import { settledAfterLoad } from "./settle";
import {
	type AssistantPart,
	emptyTranscript,
	type InputRecord,
	type PartRecord,
	type Recorded,
	type RunRecord,
	type TextRecord,
	type TranscriptState,
} from "./state";
import { showAll } from "./turns";
import type {
	ContextUse,
	MeasuredCompactions,
	ModelUse,
	RecordedUsage,
	TurnPart,
} from "./view-types";

// The transcript state as JSON, for a snapshot. What follows from the rest (change counts, the
// texts of an open run, which its reader holds, the parts and the turns, the open turns and their
// bytes) is not kept: a loaded state merges each run's parts and builds its turns and tallies
// afresh.

export interface SavedTranscript extends SavedWide {
	readonly inputs: readonly SavedInput[];
	readonly runs: readonly SavedRun[];
}

/** What every window holds whole: all but the inputs and runs. */
interface SavedWide {
	readonly status?: SessionStatus;
	readonly current?: string;
	readonly recorded?: Recorded;
	readonly steps?: readonly string[];
	readonly waits?: readonly (readonly [string, { readonly run: string; readonly id: string }])[];
	readonly usage?: RecordedUsage;
	readonly cost?: Cost;
	readonly unpriced?: true;
	readonly context?: ContextUse;
	readonly measured?: number;
	readonly unmeasured?: TranscriptState["unmeasured"];
	readonly model?: ModelUse;
	readonly selection?: JsonObject;
	readonly selected?: Selection;
}

type SavedInput = InputRecord;

interface SavedRun {
	readonly item: string;
	readonly turn?: string;
	readonly link?: string;
	readonly phase: RunPhase;
	readonly degraded?: Degraded;
	readonly startedAt?: string;
	readonly endedAt?: string;
	readonly usage?: RecordedUsage;
	readonly cost?: Cost;
	readonly unpriced?: true;
	readonly compaction?: CompactResult;
	readonly measuredCompactions?: MeasuredCompactions;
	readonly records: readonly PartRecord[];
	readonly stream?: Json;
	/** Slots with settled content, plus every remaining slot when the run has ended. */
	readonly texts?: readonly SavedText[];
}

type SavedText = TextRecord<number | null>;

export function saveTranscript(state: TranscriptState): Json {
	const saved: SavedTranscript = {
		...savedWide(state),
		inputs: [...state.inputs.values()],
		runs: [...state.runs.values()].map((run) => saveRun(run)),
	};
	return saved as unknown as Json;
}

export function savedWide(state: TranscriptState): SavedWide {
	const { steps } = state;
	return {
		...(state.status === undefined ? {} : { status: state.status }),
		...(state.current === undefined ? {} : { current: state.current }),
		...(state.recorded === undefined ? {} : { recorded: state.recorded }),
		...(steps.size === 0 ? {} : { steps: [...steps] }),
		...(state.waits.size === 0 ? {} : { waits: [...state.waits] }),
		...(state.usage === undefined ? {} : { usage: state.usage }),
		...(state.cost === undefined ? {} : { cost: state.cost }),
		...(state.unpriced === undefined ? {} : { unpriced: state.unpriced }),
		...(state.model === undefined ? {} : { model: state.model }),
		...(state.context === undefined ? {} : { context: state.context }),
		...(state.measured === undefined ? {} : { measured: state.measured }),
		...(state.unmeasured === undefined ? {} : { unmeasured: state.unmeasured }),
		...(state.selection === undefined ? {} : { selection: state.selection }),
		...(state.selected === undefined ? {} : { selected: state.selected }),
	};
}

/**
 * A run as JSON, with only `parts` when given, in shown order: a window or page cut through it.
 * It reads the records and texts those parts show, not the others.
 */
export function saveRun(run: RunRecord, parts?: readonly TurnPart[]): SavedRun {
	const { item, turn, link, phase, degraded, startedAt, endedAt, usage, cost } = run;
	const { stream, compaction, measuredCompactions, unpriced } = run;
	const { records, texts } = parts === undefined ? run : sourcesOf(run, parts);
	const savedTexts = stream === undefined ? texts : texts.filter((text) => text.settled);
	return {
		item,
		...(turn === undefined ? {} : { turn }),
		...(link === undefined ? {} : { link }),
		phase,
		...(degraded === undefined ? {} : { degraded }),
		...(startedAt === undefined ? {} : { startedAt }),
		...(endedAt === undefined ? {} : { endedAt }),
		...(usage === undefined ? {} : { usage }),
		...(cost === undefined ? {} : { cost }),
		...(unpriced === undefined ? {} : { unpriced }),
		records: records.map(withoutLive),
		...(compaction === undefined ? {} : { compaction }),
		...(measuredCompactions === undefined ? {} : { measuredCompactions }),
		...(stream === undefined ? {} : { stream: stream.save() }),
		...(savedTexts.length === 0 ? {} : { texts: savedTexts.map(saveText) }),
	};
}

/** A record as a replay gives it: a running tool part's output size is live, so never saved. */
function withoutLive(record: PartRecord): PartRecord {
	if (record.part.kind !== "tool" || record.part.outputBytes === undefined) return record;
	const { outputBytes: _live, ...part } = record.part;
	return { ...record, part };
}

/** The records and texts `parts` show, each in its run's order, as a loaded run lists them. */
function sourcesOf(run: RunRecord, parts: readonly TurnPart[]) {
	const records: number[] = [];
	const texts = new Map<number, number[]>();
	for (const part of parts) {
		const record = run.byId.get(part.id);
		if (record !== undefined) records.push(record);
		else {
			const source = textSource(run, part.id);
			if (!source) continue;
			const offsets = texts.get(source.index);
			if (offsets) offsets.push(source.offset);
			else texts.set(source.index, [source.offset]);
		}
	}
	return {
		records: records.map((index) => run.records[index] as PartRecord),
		texts: [...texts].map(([index, offsets]): TextRecord => {
			const text = run.texts[index] as TextRecord;
			if (!text.settled) return text;
			return { ...text, parts: offsets.map((offset) => text.parts[offset] as AssistantPart) };
		}),
	};
}

function saveText(text: TextRecord): SavedText {
	return { ...text, at: Number.isFinite(text.at) ? text.at : null };
}

/** The state `saveTranscript` gave, or undefined for anything else. */
export function loadTranscript(saved: Json): TranscriptState | undefined {
	if (!isSavedTranscript(saved)) return undefined;
	const data = saved;
	const state = emptyTranscript();
	loadWide(state, data);
	for (const input of data.inputs) state.inputs.set(input.item, loadInput(input));
	for (const each of data.runs) {
		const run = loadRun(each);
		if (run === undefined) return undefined;
		state.runs.set(run.item, run);
		for (const { part } of run.records)
			if (part.kind === "input") state.steerRuns.set(part.id, run);
		if (run.stream !== undefined) state.reading.set(run.item, run);
	}
	for (const input of state.inputs.values())
		for (const [at, item] of input.linked.entries()) {
			const run = state.runs.get(item);
			if (run !== undefined) run.linkedAt = at;
		}
	showAll(state);
	settledAfterLoad(state);
	return state;
}

/**
 * The Session-wide facts a snapshot of either width carries, the counterpart of `savedWide`; each
 * absent field keeps the default it was written from.
 */
function loadWide(state: TranscriptState, data: SavedWide): void {
	if (data.status !== undefined) state.status = data.status;
	if (data.current !== undefined) state.current = data.current;
	if (data.recorded !== undefined) state.recorded = { ...data.recorded };
	for (const key of data.steps ?? []) state.steps.add(key);
	for (const [id, target] of data.waits ?? []) state.waits.set(id, target);
	if (data.usage !== undefined) state.usage = data.usage;
	if (data.cost !== undefined) state.cost = data.cost;
	if (data.unpriced !== undefined) state.unpriced = data.unpriced;
	if (data.model !== undefined) state.model = data.model;
	if (data.context !== undefined) state.context = data.context;
	if (data.measured !== undefined) state.measured = data.measured;
	if (data.unmeasured !== undefined) state.unmeasured = data.unmeasured;
	if (data.selection !== undefined) state.selection = data.selection;
	if (data.selected !== undefined) state.selected = data.selected;
}

/** Only the shape is checked: a snapshot is this fold's own JSON, named and versioned. */
function isSavedTranscript(saved: Json): saved is Json & SavedTranscript {
	if (saved === null || typeof saved !== "object") return false;
	const { inputs, runs } = saved as { readonly inputs?: Json; readonly runs?: Json };
	return Array.isArray(inputs) && Array.isArray(runs);
}

function loadInput(input: SavedInput): InputRecord {
	return { ...input, phase: input.phase as InputPhase, linked: [...input.linked] };
}

function loadRun(saved: SavedRun): RunRecord | undefined {
	const stream = saved.stream === undefined ? undefined : StreamedTextReader.load(saved.stream);
	if (saved.stream !== undefined && stream === undefined) return undefined;
	const { item, turn, link, phase, degraded, startedAt, endedAt, usage, cost } = saved;
	const { records, texts, compaction, measuredCompactions, unpriced } = saved;
	const byId = new Map(records.map(({ part }, index) => [part.id, index]));
	const savedTexts = (texts ?? []).map(
		(text): TextRecord => ({ ...text, at: text.at ?? Number.POSITIVE_INFINITY }),
	);
	const loaded =
		stream === undefined
			? savedTexts
			: readTexts(item, stream, new Map(savedTexts.map((text) => [text.slot, text])));
	stream?.changes();
	const run: RunRecord = {
		item,
		...(turn === undefined ? {} : { turn }),
		...(link === undefined ? {} : { link }),
		phase,
		...(degraded === undefined ? {} : { degraded }),
		...(startedAt === undefined ? {} : { startedAt }),
		...(endedAt === undefined ? {} : { endedAt }),
		...(usage === undefined ? {} : { usage }),
		...(cost === undefined ? {} : { cost }),
		...(unpriced === undefined ? {} : { unpriced }),
		records: [...records],
		...(compaction === undefined ? {} : { compaction }),
		...(measuredCompactions === undefined ? {} : { measuredCompactions }),
		byId,
		...(stream === undefined ? {} : { stream }),
		texts: loaded,
		slots: new Map(loaded.map((text, index) => [text.slot, index])),
		assistantParts: new Map(),
		shown: emptyShown(),
		unsettled: 0,
		bytes: 0,
	};
	for (const text of loaded) if (text.settled) indexAssistant(run, text.slot, text.parts);
	merge(run);
	return run;
}
