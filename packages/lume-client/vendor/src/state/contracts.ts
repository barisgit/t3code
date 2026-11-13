import type {
	ActiveAssistantTextSnapshot,
	BackgroundCallSnapshot,
	BackgroundCallStatus,
	CollectionId,
	CompactionSnapshot,
	JsonValue,
	ListedItem,
	LiveStateSnapshot,
	NeedsYouSets,
	ObservedItemOutcome,
	PendingInputSnapshot,
	PendingUiInteraction,
	ProtocolValue,
	SessionDescriptor,
	SessionErrorSnapshot,
	SessionEvent,
	StoredOutputRef,
	ToolActivityFact,
	ToolOccurrence,
	ToolOutcome,
	ToolOutcomeStatus,
	ToolResultCut,
	ToolSnapshotBounds,
	UiSurfaceState,
	UnknownSessionEvent,
} from "@repo/protocol";
import type {
	AccountSwitchNotice,
	CompactionFailureNotice,
	ModelFallbackNotice,
	StepRetryNotice,
} from "./notices";
import type { Transcript } from "./transcript";

/**
 * The attachment snapshot's live state as events keep it current. `pendingInputs` is always
 * present: an older producer that omits it has none to report.
 */
export type LiveSessionState = LiveStateSnapshot & {
	readonly pendingInputs: readonly PendingInputSnapshot[];
};

/**
 * Pure per-attachment session state. Durable transcript identity is
 * `(sessionId, entryId)`; progress events are ephemeral live state.
 */
export interface SessionViewState {
	readonly descriptor: SessionDescriptor | undefined;
	readonly liveState: LiveSessionState;
	/** Durable append order; reconciled from events and entry pages. */
	readonly transcript: Transcript;
	/** What lies before the oldest retained transcript entry. */
	readonly olderHistory: OlderHistory;
	readonly pendingInteractions: readonly PendingUiInteraction[];
	readonly surfaces: readonly UiSurfaceState[];
	/** Granted capability strings from the attach snapshot, unknown ones retained. */
	readonly capabilities: readonly string[];
	readonly renderers: readonly string[];
	/** The collections the host serves for this attachment; none from a host that serves none. */
	readonly collections: readonly CollectionId[];
	/** Ephemeral tool lifecycle in first-seen occurrence order, with bounded settled evidence. */
	readonly toolActivity: readonly ToolActivity[];
	/** Latest observed request delivery per entry/tool call; cleared on reconnect. */
	readonly toolMediaDelivery: readonly SessionEventOf<"tool_media_delivery">[];
	/** Live assistant text by first-seen response/content identity; ephemeral, not durable. */
	readonly assistantText: readonly AssistantTextActivity[];
	/** Reasoning-local identity, independent of assistant text ordinals. */
	readonly assistantReasoning: readonly AssistantReasoningActivity[];
	/**
	 * Live background calls in start order, unique by `callId`: seeded from the attach snapshot,
	 * added on `call_background`, removed on `call_end`. Service calls are included.
	 */
	readonly backgroundCalls: readonly BackgroundCallSnapshot[];
	/**
	 * The Session's own and tree needs-you sets as the host sent them: seeded from the attach
	 * snapshot, replaced whole by `needs_you`. Labels stay data; the fold interprets no reason.
	 */
	readonly needsYou: NeedsYouSets;
	/** Bounded tail of every observed `call_end`, oldest first; ephemeral. */
	readonly endedCalls: readonly EndedBackgroundCall[];
	/** Current tree items, oldest first, keyed by (sessionId, id), shared by every surface. */
	readonly items: readonly ListedItem[];
	/** Full-union count; approximate when itemPartial is true. */
	readonly itemTotal: number;
	readonly itemPartial: boolean;
	/** Continuation after the last loaded page, absent when all rows have been listed. */
	readonly itemNextCursor?: string;
	/** Latest tree invalidation revision, when supplied by the host. */
	readonly itemRevision?: number;
	/** Why the latest tree listing failed; readable rows remain available. */
	readonly itemError?: string;
	/** Bounded tail of observed `item_closed` outcomes, oldest first; ephemeral. */
	readonly itemOutcomes: readonly ObservedItemOutcome[];
	/** Bounded tail of future-vocabulary events, retained as tagged unknowns. */
	readonly unknownEvents: readonly UnknownSessionEvent[];
	/** The latest model step retry, until the next step ends or the turn ends; ephemeral. */
	readonly stepRetry?: StepRetryNotice;
	/**
	 * The latest model fallback of the running turn, until the turn ends; ephemeral. The rest of
	 * the turn runs on `to`, so unlike `stepRetry` a later step ending does not clear it.
	 */
	readonly modelFallback?: ModelFallbackNotice;
	/**
	 * The latest forced account move of the running turn, until the turn ends; ephemeral. It
	 * shares one line with `modelFallback`: whichever arrived later is the one set.
	 */
	readonly accountSwitch?: AccountSwitchNotice;
	/** The running compaction, from `compaction_start` or the attach snapshot until `compaction_end`. */
	readonly compaction?: CompactionSnapshot;
	/** The latest failed or aborted compaction and provisional summary, until the next compaction or turn starts; ephemeral. */
	readonly compactionFailure?: CompactionFailureNotice;
	/**
	 * The host's masked, bounded reasons for the model errors that ended turns while attached, by
	 * turn, oldest first, at most {@link TURN_FAILURE_DETAIL_LIMIT}; ephemeral. Each belongs to the
	 * turn's durable `turn_ended` entry, so later turns and attach snapshots keep it; no snapshot
	 * supplies one.
	 */
	readonly turnFailureDetails: readonly TurnFailureDetail[];
	/**
	 * Failures reported live or supplied by an attach snapshot, oldest first, at most
	 * {@link SESSION_ERROR_LIMIT}; ephemeral. Each stays until a turn that started after it ends:
	 * one reported just before a turn starts (a failed turn config refresh) outlives that start.
	 * Attach snapshots replace the list, including clearing marks, so gaps lose no held errors.
	 */
	readonly sessionErrors: readonly SessionErrorNotice[];
	/**
	 * Tool calls whose input started since the latest `step_start`, so `step_retry` drops exactly
	 * the discarded attempt's calls (step indices restart every turn). Absent until a step starts
	 * while attached.
	 */
	readonly stepToolCallIds?: readonly string[];
	/** Response id of the latest `step_start`, recorded on the calls first seen in that step. */
	readonly stepResponseId?: string;
	readonly status: "live" | "recovering" | "detached";
	/**
	 * Why re-attaching after `reset_required` has not succeeded: the failed attempts so far and the
	 * latest failure's message. With `recovering` the client is retrying; with `detached` the
	 * failure is permanent. Cleared by the next attach snapshot.
	 */
	readonly reattachFailure?: ReattachFailure;
}

export interface ReattachFailure {
	readonly attempts: number;
	readonly message: string;
}

/** The known session event of one `type`, as its per-event reducer receives it. */
export type SessionEventOf<T extends SessionEvent["type"]> = Extract<
	SessionEvent,
	{ readonly type: T }
>;

export interface Applied {
	readonly state: SessionViewState;
	readonly changed: readonly ChangedDomain[];
}

/** State domains used to tag coalesced change notifications. */
export type ChangedDomain =
	| "transcript"
	| "liveState"
	| "surfaces"
	| "pendingInteractions"
	| "descriptor"
	| "assistantText"
	| "assistantReasoning"
	| "toolActivity"
	| "toolMediaDelivery"
	| "stepRetry"
	| "modelFallback"
	| "accountSwitch"
	| "compaction"
	| "turnFailureDetails"
	| "sessionErrors"
	| "backgroundCalls"
	| "needsYou"
	| "items"
	| "unknownEvents"
	| "olderHistory"
	| "recovery";

/**
 * The history before the oldest retained transcript entry.
 *
 * `start`: the transcript holds the Session's first entry. `more`: older entries remain unloaded.
 * `loading`: an older page is in flight. `failed`: the latest older page failed with `error`;
 * loading again retries it.
 */
export interface OlderHistory {
	readonly status: "start" | "more" | "loading" | "failed";
	/**
	 * Entries before the oldest retained one, when the server reports Session totals. Zero at
	 * `start`.
	 */
	readonly unloaded?: number;
	/**
	 * Whether older history was ever missing (loaded by pages or pruned), so a reader that reaches
	 * `start` can mark it. A Session whose first page held everything never pages.
	 */
	readonly paged: boolean;
	readonly error?: string;
}

/**
 * Ephemeral lifecycle keyed by durable occurrence, or provisional response/call identity.
 * Revisions order one occurrence only; reused provider ids may coexist without sharing facts.
 * Legacy records without either anchor retain the latest-occurrence compatibility fold.
 */
export interface ToolActivity {
	readonly toolCallId: string;
	readonly toolId: string;
	readonly toolName: string;
	readonly stepIndex: number;
	readonly revision: number;
	readonly phase: "input" | "admitted" | "execution" | "settled";
	/** `unknown` marks retired evidence: ownership ended with no recorded outcome. */
	readonly status: "input" | "running" | "unknown" | ToolOutcomeStatus;
	/**
	 * The Session-local call id (`c17`) from `tool_start`, so a running call can be named before
	 * its outcome carries the id; replay reads it from the Step's `callIds`.
	 */
	readonly callId?: string;
	readonly parent?: string;
	/** Target id of a call routed off the app target, such as a wrap leaf; absent otherwise. */
	readonly target?: string;
	readonly childSessionIds: readonly string[];
	readonly activity: readonly ToolActivityFact[];
	readonly input?: ProtocolValue;
	readonly rawSnapshot?: string;
	readonly parsedSnapshot?: ProtocolValue;
	readonly latestUpdate?: ProtocolValue;
	readonly bounds?: ToolSnapshotBounds;
	readonly outcome?: ToolOutcome;
	/** The settled call's result as the model received it (`tool_end.result`), when sent. */
	readonly result?: ProtocolValue;
	/** Where `result` was cut at the model boundary (`tool_end.cut`), when it was. */
	readonly cut?: ToolResultCut;
	/**
	 * Provisional response identity from the producer, or the observed step for older events.
	 * Durable toolStartedEntryId takes precedence after admission, including recovered calls.
	 */
	readonly responseId?: string;
	/** Acknowledged reply or nested-call anchor; together with toolCallId names the occurrence. */
	readonly toolStartedEntryId?: string;
	/** Exact executing parent; present only for nested calls. */
	readonly parentOccurrence?: ToolOccurrence;
	/**
	 * The call's forms as its tool's declared card gave them (`tool_forms`): `null` when the card
	 * gave none, absent when the tool declares no card or nothing was sent yet. Opaque here;
	 * renderers validate them.
	 */
	readonly forms?: JsonValue | null;
}

export interface AssistantTextActivity {
	readonly stepIndex: number;
	readonly responseId: string;
	readonly contentIndex: number;
	readonly revision: number;
	readonly textSnapshot: string;
	readonly bounds: ActiveAssistantTextSnapshot["bounds"];
}

/** Live reasoning; `durationMs` is the part's thinking time, present once the part ended. */
export interface AssistantReasoningActivity extends AssistantTextActivity {
	readonly durationMs?: number;
	readonly span?: { readonly startedAt: number; readonly endedAt?: number };
}

/** The observed end of a background call, as carried by `call_end`. */
export interface EndedBackgroundCall {
	readonly callId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly status: BackgroundCallStatus;
	/** Absent only for `lost`. */
	readonly durationMs?: number;
	/** The output the call recorded; read it by this reference, never by `callId`. */
	readonly storedOutput?: StoredOutputRef;
}

/** The reason for the failure that ended one turn, as `turn_failure_detail` gave it. */
export interface TurnFailureDetail {
	/** The `turnId` of the turn's `turn_ended` entry. */
	readonly turnId: string;
	readonly detail: string;
}

/** Bound for retained turn failure reasons; oldest are dropped first. */
export const TURN_FAILURE_DETAIL_LIMIT = 32;

/** One observed `session_error`, or a recent error supplied by the attach snapshot. */
export type SessionErrorNotice = SessionErrorSnapshot;

/** Bound for retained Session errors; oldest are dropped first. */
export const SESSION_ERROR_LIMIT = 8;

/** Bound for retained item outcomes; oldest are dropped first. */
export const ITEM_OUTCOME_LIMIT = 64;

/** Bound for retained unknown events; oldest are dropped first. */
export const UNKNOWN_EVENT_LIMIT = 32;

/** Bound for retained call ends; oldest are dropped first. */
export const ENDED_CALL_LIMIT = 256;
