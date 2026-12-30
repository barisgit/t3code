import type { Cost, Json, JsonObject } from "@repo/data";
import type { Degraded } from "@repo/fold";
import type {
	CompactResult,
	Delivery,
	InputPresentation,
	Selection,
	SessionStatus,
	StreamedTextReader,
} from "@repo/session-model";
import { PersistentList } from "./list";
import type { InputPhase, RunPhase } from "./machines";
import type {
	CompactionPart,
	ContextUse,
	DeliveryPart,
	InputPart,
	LinkedRunView,
	LiveThinking,
	MeasuredCompactions,
	ModelUse,
	NoticePart,
	ReasoningPart,
	RecordedUsage,
	SwitchPart,
	TextPart,
	ToolPart,
	TurnPart,
	TurnView,
	WaitPart,
} from "./view-types";

// What the transcript fold keeps of one Session: each input with its phase, each run with its
// phase, its records, its texts and the parts they make, and the turns they make (`turns.ts`).
// Parts and turns are immutable objects, replaced when they change, in immutable lists, so a view
// shows them as they are; only the open runs keep a text reader.

export interface TranscriptState {
	/** The last `status` event read; live, so absent until one arrives. */
	status?: SessionStatus;
	/** By item, in admission order. */
	readonly inputs: Map<string, InputRecord>;
	/** Joined inputs by item, including those restored from a partial window. */
	readonly steerRuns: Map<string, RunRecord>;
	/** By item, in the order they started. */
	readonly runs: Map<string, RunRecord>;
	/** The open runs a turn shows, whose text readers read every event. */
	readonly reading: Map<string, RunRecord>;
	/** The item of the run going now: the one an input consumed by another run joins. */
	current?: string;
	/**
	 * The latest entry read: its seq and time, and the Call a `call` event derived from it named.
	 * The events derived from an entry share its seq and come after it, so they take its time, and
	 * a `wait` event its Call, from here; it is saved, as a reader may resume between them.
	 */
	recorded?: Recorded;
	/**
	 * Open callback Calls by key. A model invocation contributes on the Call's final record, even
	 * if that record is delivered again or the run is outside the window.
	 */
	readonly steps: Set<string>;
	/** Open wait ids to exact parts, including between a Call outcome and its derived close. */
	readonly waits: Map<string, { readonly run: string; readonly id: string }>;
	/** Every run's counted steps' usage and cost, kept as running sums. */
	usage?: RecordedUsage;
	cost?: Cost;
	/** Set once a counted step recorded no price for what it used, before or after a first price. */
	unpriced?: true;
	context?: ContextUse;
	/** The input and reply the last answered step's provider counted, since the last compaction. */
	measured?: number;
	/** The last compaction while no later step measured it: its run, its part and `measured` then. */
	unmeasured?: { readonly run: string; readonly id: string; readonly before?: number };
	model?: ModelUse;
	selection?: JsonObject;
	/** The latest `resolved` selection a switch recorded: what the next turn runs. */
	selected?: Selection;
	/** The inputs pending or in their turn, as a view shows them, in admission order. */
	turns: PersistentList<TurnView>;
	/** Each shown input's index in `turns`, by item. */
	readonly turnAt: Map<string, number>;
	/** The inputs and runs the event being folded changed, shown again once it is folded. */
	readonly changed: Set<InputRecord | RunRecord>;
	/** Counts the changes, so a view knows whether to look again. */
	version: number;
	/**
	 * The turn of each run that shows in one, by run item: its own input's, or the turn its link
	 * joined. It names the runs a window left out of a turn it holds too, so a link to one of them
	 * finds its turn (`held.ts`).
	 */
	readonly turnOf: Map<string, string>;
	/** The shown inputs whose turn a window pins (`settle.ts`): it holds them whole. */
	readonly open: Set<string>;
	/** Each shown turn's tally of what pins it and what it weighs (`settle.ts`), by item. */
	readonly tallies: Map<string, Tally>;
	/** The saved bytes of the closed turns, each counted as it is now (`settle.ts`). */
	closedBytes: number;
	/**
	 * How many events had an effect on something this state does not hold, as a window left it
	 * out, which they skipped (`Fold.outside`, `held.ts`); not saved.
	 */
	outside: number;
	/** Whether the event being folded skipped an effect (`held.ts`). */
	missed: boolean;
}

/**
 * What a shown turn's runs add up to, kept as they change so a change costs the same however many
 * runs or parts the turn has: how many of its held runs have not ended with their outcome, how
 * many of their Calls pin it, and the bytes of its head and held parts. `counted` is what
 * `closedBytes` holds of it: its bytes while it is closed, else 0.
 */
export interface Tally {
	live: number;
	unsettled: number;
	head: number;
	parts: number;
	counted: number;
}

/** What one run adds to its turn's tally, as it was last added. */
export interface Share {
	readonly live: number;
	readonly unsettled: number;
	readonly bytes: number;
}

export interface Recorded {
	readonly seq: number;
	readonly at: string;
	call?: { readonly run: string; readonly id: string };
	/** Whether the entry opens a Call (a kernel `call.intent` or `wait`): its record creates a part. */
	opens?: true;
}

/** One input the inbox admitted. */
export interface InputRecord {
	readonly item: string;
	readonly key: string;
	readonly from: string;
	readonly kind: "input" | "compact";
	readonly input: Json;
	presentation?: readonly InputPresentation[];
	readonly delivery?: Delivery;
	/** The seq of the event that admitted it: turns stand in its order. */
	readonly position: number;
	phase: InputPhase;
	/** The linked runs that carry results of Calls its runs released, by item, in start order. */
	readonly linked: string[];
	degraded?: Degraded;
}

/** One run, of an input or of a late result. */
export interface RunRecord {
	readonly item: string;
	/** The input whose turn shows it: its own, or for a linked run the turn it carries a result to. */
	turn?: string;
	/** For a linked run, the key of the released Call whose result it carries. */
	link?: string;
	phase: RunPhase;
	degraded?: Degraded;
	/** When its `run.start` and `run.end` were recorded. */
	startedAt?: string;
	endedAt?: string;
	/** A compact request’s recorded result. */
	compaction?: CompactResult;
	/** What its compactions measured, by part id. */
	measuredCompactions?: MeasuredCompactions;
	/** Its counted steps' usage and cost, summed. */
	usage?: RecordedUsage;
	cost?: Cost;
	/** Set once a counted step recorded no price for what it used, before or after a first price. */
	unpriced?: true;
	/** Tool and wait Calls, joined steers, switches and compactions, in log order. */
	readonly records: PartRecord[];
	/**
	 * A record's index in `records`, by its part's `id` (a tool or wait Call's id, a joined steer's
	 * item, a switch's or compaction's entry key), so a loaded snapshot rebuilds it from the parts
	 * it saved, and a unit's key finds its part without reading the others.
	 */
	readonly byId: Map<string, number>;
	/** Reads the run's text while it is open and a turn shows it. */
	stream?: StreamedTextReader;
	/**
	 * Its open model streams' live thinking by text slot and span, with the Call of each and the
	 * UTF-8 bytes of the text it keeps; not saved.
	 */
	thinking?: Map<
		string,
		{ readonly call: string; readonly bytes: number; readonly view: LiveThinking }
	>;
	/** Its text slots in reader order, including the ordered assistant parts they settle into. */
	readonly texts: TextRecord[];
	/** A text's index in `texts`, by its slot. */
	readonly slots: Map<string, number>;
	/** A settled assistant part's position in its slot, by its own id. */
	readonly assistantParts: Map<string, { readonly slot: string; readonly offset: number }>;
	/** Its records and texts merged in log order, as a turn shows them. */
	shown: Shown;
	/** For a linked run, as its turn shows it. */
	view?: LinkedRunView;
	/** For a linked run, its index in its turn's `linked`, so a unit's key finds it at once. */
	linkedAt?: number;
	/**
	 * For a linked run, its index in its turn view's `linked`, which lists the linked runs the
	 * state holds: a window keeps a suffix of them, so it may differ from `linkedAt`.
	 */
	shownAt?: number;
	/** Its tool and wait Calls that pin its turn (`settle.ts`). */
	unsettled: number;
	/** The saved bytes of its records, and of its texts once it ended and they are final. */
	bytes: number;
	/** What it last added to its turn's tally (`settle.ts`); not saved. */
	share?: Share;
}

/** A record and the seq of its first event, which places it among the run's texts. */
export interface PartRecord {
	readonly seq: number;
	readonly part: RecordPart;
}

/** The parts a run keeps as records: all but its texts. */
export type RecordPart =
	| ToolPart
	| WaitPart
	| InputPart
	| DeliveryPart
	| SwitchPart
	| CompactionPart
	| NoticePart
	| ReasoningPart;

export type AssistantPart = TextPart | ReasoningPart;

/** One model stream at `StreamedTextReader.at`, provisional or settled from recorded content. */
export type TextRecord<Position = number> = {
	readonly slot: string;
	readonly at: Position;
} & (
	| { readonly parts: readonly [TextPart]; readonly settled?: never }
	| { readonly parts: readonly AssistantPart[]; readonly settled: true }
);

/**
 * A run's parts as one persistent list, and where each record and text stands in it, so a change
 * replaces or appends one part (`parts.ts`).
 */
export interface Shown {
	parts: PersistentList<TurnPart>;
	/** The index in `parts` of each record. */
	readonly recordAt: number[];
	/** The index in `parts` of each text, by its index in `texts`. */
	readonly textAt: number[];
	/** The latest place among the texts. */
	lastTextAt: number;
	/** The first text at lastTextAt, in reader order; derived, never saved. */
	lastTextFrom: number;
}

export function emptyTranscript(): TranscriptState {
	return {
		inputs: new Map(),
		steerRuns: new Map(),
		runs: new Map(),
		reading: new Map(),
		turns: PersistentList.empty(),
		turnAt: new Map(),
		changed: new Set(),
		version: 0,
		steps: new Set(),
		waits: new Map(),
		turnOf: new Map(),
		open: new Set(),
		tallies: new Map(),
		closedBytes: 0,
		outside: 0,
		missed: false,
	};
}
