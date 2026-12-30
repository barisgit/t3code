import type { Cost, Failure, Json, JsonObject, ToolResultMedia, Usage } from "@repo/data";
import type { Degraded } from "@repo/fold";
import type {
	CallKind,
	CallStatus,
	CompactResult,
	Delivery,
	InputPresentation,
	Selection,
	SessionStatus,
	WaitInfo,
} from "@repo/session-model";
import type { WaitPhase } from "./facts/waits";
import type { PersistentList } from "./list";

/** Independently recorded token fields; a sum covers only values the log reports. */
export type RecordedUsage = Partial<Usage>;

/** The actual model invocation last recorded, not the selection for a later turn. */
export interface ModelUse {
	readonly model: string;
	readonly thinking?: string;
}

/** What a reader shows of one Session. */
export interface TranscriptView {
	/** The last `status` event read; absent until one arrives, as for a late reader of an idle Session. */
	readonly status?: SessionStatus;
	/**
	 * The inputs still pending and those that opened a turn, in the order the inbox admitted them.
	 * The list and each turn stay the same objects until an event changes them, and a change copies
	 * only near the turn it changes.
	 */
	readonly turns: PersistentList<TurnView>;
	/** Client-only boundary: earlier parts of this run's turn may be outside the loaded suffix. */
	readonly missingPrefix?: { readonly turn: string; readonly run: string };
	/** What every run's recorded model steps used and cost, summed; absent until one is in. */
	readonly usage?: RecordedUsage;
	readonly cost?: Cost;
	/**
	 * The model in effect: the latest recorded invocation's, failed attempts included, or after a
	 * switch that resolved, the switch's selected model and level until the next invocation records
	 * what it ran (a fallback may differ from the selected head). Absent until either is recorded.
	 */
	readonly model?: ModelUse;
	/**
	 * The latest answered step's model and the input tokens it sent: what its context held; after a
	 * compaction, the tokens the edit estimated until the next step answers.
	 */
	readonly context?: ContextUse;
	/**
	 * The fields the switches that resolved asked for, merged by `switched` in `@repo/session-model`:
	 * `model`, and the fields a host switches, such as its agent or preset. A host selection-intent note replaces this baseline and clears the old resolution. What a request asks for,
	 * not what it resolved to: `selected` is that.
	 */
	readonly selection?: JsonObject;
	/**
	 * What the next turn runs: the latest selection a switch recorded as `resolved`, which is also
	 * what `latestSelection` reads from the log. A switch that recorded none, such as a refused one,
	 * leaves it as it was.
	 */
	readonly selected?: Selection;
}

export interface ContextUse {
	readonly model: string;
	/** The step's input tokens, cached ones included. */
	readonly inputTokens: number;
}

/** One input and what its own run made of it, then the runs that carried its late results. */
export interface TurnView {
	/** The inbox item's id, unique in the Session. */
	readonly item: string;
	/**
	 * Where the inbox admitted it, the seq of the event that did: turns stand in this order, also
	 * when a reader is given an older one after newer ones.
	 */
	readonly position: number;
	/** The key it was sent with: a sender that showed it before admission finds it by this. */
	readonly key: string;
	/** Who sent it (`InboxItem.from`). */
	readonly from: string;
	/** `compact` for a `compact()` request, which runs as a turn of its own with no input. */
	readonly kind: "input" | "compact";
	/** A compact request’s recorded result; absent on ordinary turns. */
	readonly compaction?: CompactResult;
	/** The input as it was sent; its shape is the harness's. Null for a compaction request. */
	readonly input: Json;
	/** Validated display hints, one per text part. The input itself is unchanged. */
	readonly presentation?: readonly InputPresentation[];
	/** Admission delivery for input turns; absent for compaction requests. */
	readonly delivery?: Delivery;
	/**
	 * `pending` until its run starts, then its own run's: `running` while it runs or waits, `held`
	 * while the Session holds it for `recover`, then how it ended: `failed` for an error envelope
	 * or a turn that stopped `failed`, `aborted` or `limit`. Later linked runs never change it.
	 */
	readonly state: TurnState;
	readonly failure?: Failure;
	/** When its own run failed as a turn that stopped short of an answer, how that turn stopped. */
	readonly stop?: ShortStop;
	/** When its own run started and ended, as the log recorded them (`Entry.at`). */
	readonly startedAt?: string;
	readonly endedAt?: string;
	/**
	 * What its own run's recorded model steps used and cost, summed; absent until a step that
	 * reports them is in. `cost.complete` is false if any of them lacks a price.
	 */
	readonly usage?: RecordedUsage;
	readonly cost?: Cost;
	/** What its own run's compactions measured (`MeasuredCompactions`); absent until one is in. */
	readonly measuredCompactions?: MeasuredCompactions;
	/**
	 * Its own run's parts in log order: a tool or wait Call at its first record, a joined steer at its
	 * consumption, a text at its first recorded batch, or until one is in, just after the entries
	 * its first live batch followed. The list and each part stay the same objects until an event
	 * changes them, and a change copies only near the part it changes.
	 */
	readonly parts: PersistentList<TurnPart>;
	/**
	 * The runs that carried results of Calls its runs released, in the order they started. As with
	 * `parts`, a change to one linked run replaces it alone.
	 */
	readonly linked: PersistentList<LinkedRunView>;
	/** Its own run's model streams thinking now (`LiveThinking`); absent when none is. */
	readonly thinking?: readonly LiveThinking[];
	/** The latest event its input or its own run could not take; it shows the state before it. */
	readonly degraded?: Degraded;
}

/**
 * The reasoning a model stream of a run has sent so far in one span of its thinking, while its
 * `callback` Call is open. It is live, like `status`: read from `reasoning` events only, never
 * saved, paged or windowed, so a reader shows what it received since it subscribed. Once the Call
 * is recorded, or the run is held, resumes or ends, it leaves, and the Step's recorded reasoning
 * parts stand in the run's parts, the first of the span's run of them with the part's `id`.
 */
export interface LiveThinking {
	/** Its text so far, and its span: `endedAt` once that ended. */
	readonly part: ReasoningPart;
	/**
	 * The id of its stream's text part. It stands before that part, or with `after` (the span
	 * started once the stream had text) after it and the stream's earlier spans that stand there.
	 */
	readonly text: string;
	readonly after?: true;
}

export type TurnState = "pending" | "running" | "held" | "done" | "failed";

/** How a turn that stopped short of an answer stopped (`Turn["stop"]`). */
export type ShortStop = "failed" | "aborted" | "limit";

/** A run that carried a released Call's result back to the turn that released it. */
export interface LinkedRunView {
	readonly item: string;
	/** The released Call's key. */
	readonly call: string;
	readonly state: Exclude<TurnState, "pending">;
	readonly failure?: Failure;
	/** When it failed as a turn that stopped short of an answer, how that turn stopped. */
	readonly stop?: ShortStop;
	readonly startedAt?: string;
	readonly endedAt?: string;
	readonly usage?: RecordedUsage;
	readonly cost?: Cost;
	readonly measuredCompactions?: MeasuredCompactions;
	readonly parts: PersistentList<TurnPart>;
	readonly thinking?: readonly LiveThinking[];
	readonly degraded?: Degraded;
}

export type TurnPart =
	| TextPart
	| ReasoningPart
	| ToolPart
	| WaitPart
	| InputPart
	| DeliveryPart
	| SwitchPart
	| CompactionPart
	| NoticePart;

/** A recorded Step’s reasoning, without live timing. */
export interface ReasoningPart {
	readonly kind: "reasoning";
	/**
	 * `<text>:reasoning:<span>` for live thinking, and recorded for the first part of each run of
	 * reasoning parts and the aggregate reasoning field, `<text>` its stream's text part id; else
	 * the recorded Call id plus the message/content ordinal.
	 */
	readonly id: string;
	readonly text: string;
	/**
	 * When its stream started and stopped thinking: the recorded span its run of reasoning parts
	 * shares (`RecordedStep.reasoningSpans`), absent when none was recorded. A live part has
	 * `startedAt`, and `endedAt` once the stream's thinking ended.
	 */
	readonly startedAt?: string;
	readonly endedAt?: string;
	/** The UTF-8 bytes of a long live span's start it no longer holds; absent when none. */
	readonly omittedBytes?: number;
}

/** Live text for one model stream or a recorded assistant text part. */
export interface TextPart {
	readonly kind: "text";
	/** The provisional stream id for its first text, or the recorded content id for later text. */
	readonly id: string;
	readonly text: string;
	/** Its `callback` Call is not recorded yet. */
	readonly streaming: boolean;
	/** Its run has ended, so no batch extends it any more (`isFinished`). */
	readonly final: boolean;
}

/** One tool Call of the run. */
export interface ToolPart {
	readonly kind: "tool";
	/** The Call's id (`CallRecord.id`), unique in the Session: `calls({ id })` gives its record. */
	readonly id: string;
	/** The tool's name, from the Call's record. */
	readonly tool?: string;
	readonly status: CallStatus;
	/** Set once the Call yielded: its caller went on, and its result comes later. */
	readonly yielded?: true;
	/** Set once the Call is recorded detached: nobody waits on it, as on a service. */
	readonly detached?: true;
	readonly input?: Json;
	/** Recorded value within the safety bound, and no larger than 1 KiB when text is present. */
	readonly value?: Json;
	/** The UTF-8 bytes of the recorded value's JSON, given only when it is over the bound and so left out. */
	readonly valueBytes?: number;
	/** Recoverable value omitted beside present text; bytes of its whole UTF-8 JSON. */
	readonly valueOmitted?: { readonly bytes: number };
	/**
	 * The text the model received for the result; over `TOOL_OUTPUT_LIMIT_BYTES`, its head: the
	 * longest start within the bound that ends at a whole character.
	 */
	readonly text?: string;
	/** The UTF-8 bytes of the whole text, given only when `text` is its head. */
	readonly textBytes?: number;
	readonly failure?: Failure;
	/** The media the result named, as its Call's record holds them; `media.read` gives the bytes. */
	readonly media?: readonly ToolResultMedia[];
	/**
	 * The child Sessions the `session` Calls made inside this Call started, in the order they were
	 * made; absent while it made none.
	 */
	readonly children?: readonly string[];
	/** Untrusted inspection hints, never births. Check both endpoints against the current catalog. */
	readonly references?: readonly { readonly parent: string; readonly child: string }[];
	/**
	 * While the Call runs, the UTF-8 bytes its output had grown to by the latest `call-output`
	 * event: live, so a replay, a snapshot and a settled part have none. The output itself is read
	 * (`calls({ id })`, `CallRecord.output`) when this exceeds what was last read.
	 */
	readonly outputBytes?: number;
	/**
	 * When the Call started and when it reached a final status: the time of the entry its first
	 * record, and its first final record, derive from. A reader of a running Call counts from here.
	 */
	readonly startedAt?: string;
	readonly endedAt?: string;
	/**
	 * The latest record it could not take before it was finished; it shows the status before it.
	 * One it could not take after marks its run degraded.
	 */
	readonly degraded?: Degraded;
}

/** A recorded wait Call, hydrated by its wait event and settled by its derived close. */
export interface WaitPart {
	readonly kind: "wait";
	/** The wait Call's id (`CallRecord.id`), unique in the Session. */
	readonly id: string;
	/** The immediate enclosing Call's id, when recorded; not necessarily a tool. */
	readonly in?: string;
	readonly status: CallStatus;
	/** Answerable wait identity, key, schema and presentation metadata, exactly as recorded. */
	readonly wait?: WaitInfo;
	/** Absent for clock waits, which have no answerable wait event. */
	readonly phase?: WaitPhase;
	/** The recorded answer, including false and null; absent when no answer was recorded. */
	readonly answer?: Json;
	/** What it waits for, from its `wait` event (`WaitInfo.title`). */
	readonly title?: string;
	/** As for a tool part: from the entries its first and its first final record derive from. */
	readonly startedAt?: string;
	readonly endedAt?: string;
	readonly degraded?: Degraded;
}

/** An input the run joined at a step boundary: a steer, which opens no turn of its own. */
export interface InputPart {
	readonly kind: "input";
	/** The inbox item's id. */
	readonly id: string;
	readonly key: string;
	readonly from: string;
	readonly input: Json;
	/** Validated display hints, one per text part. The input itself is unchanged. */
	readonly presentation?: readonly InputPresentation[];
}

/**
 * A released Call's late result or a report that the run joined at a step boundary, as the
 * Session recorded its delivery: not an input, though the model reads it as a user-role message.
 */
export interface DeliveryPart {
	readonly kind: "delivery";
	/** The delivering inbox item's id. */
	readonly id: string;
	/** The call and tool the delivery names; `tool` is empty for a Call that is no tool's. */
	readonly call: string;
	readonly tool: string;
	/**
	 * The Session id of the Call whose outcome it is (`DeliveryRecord.record`): a released tool
	 * Call's is its `ToolPart.id`, so a reader finds the card the result belongs to.
	 */
	readonly record: string;
	/** The kind of the Call it delivers. */
	readonly of: CallKind;
	/** The report member it shows, as the report's tool labels it. */
	readonly member?: string;
	/** Who a report is from and how its members ended, which a reader names it by. */
	readonly from?: string;
	readonly outcome?: string;
	/** The call ended with no result. */
	readonly unknown?: true;
	/** What the model read of it, within the tool output bound; `textBytes` is its whole size when cut. */
	readonly text: string;
	readonly textBytes?: number;
}

/** A switch the run recorded: with its input, or with a steer at the boundary it joined. */
export interface SwitchPart {
	readonly kind: "switch";
	/** The switch entry's key, unique in the Session. */
	readonly id: string;
	/** What it asked to switch: every field of the prompt but `prompt`, such as `model`. */
	readonly fields: JsonObject;
	/** Why the request did not resolve; the selection in force stayed. Absent when it switched. */
	readonly refused?: string;
}

/** A notice the host recorded in the run, a sentence its reader shows as it is. */
export interface NoticePart {
	readonly kind: "notice";
	/** The notice entry's key, unique in the Session. */
	readonly id: string;
	readonly text: string;
}

/** A compaction the run recorded: from here on the model reads the compacted history. */
export interface CompactionPart {
	readonly kind: "compaction";
	/** The context edit's entry key, unique in the Session. */
	readonly id: string;
	/** The compaction's name. */
	readonly name?: string;
	/** Verbatim recorded context edit, including replaced IDs and replacement messages. */
	readonly edit?: JsonObject;
}

/**
 * What a run's compactions did to the context as the provider counted it, by the id of their part.
 * One is in once a later step answers and reports its input, before any later compaction.
 */
export type MeasuredCompactions = Readonly<Record<string, MeasuredCompaction>>;

export interface MeasuredCompaction {
	/** The input and reply of the last answered step before it; absent when none was counted. */
	readonly before?: number;
	/** The input of the first answered step after it. */
	readonly after: number;
}
