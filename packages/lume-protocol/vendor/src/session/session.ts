import type { CollectionId } from "../collections/collections";
import type { CompactionSnapshot } from "./compaction-snapshot";
import type { SessionDescriptor, SessionOrigin } from "./discovery";
import type {
	AttemptEntryKind,
	CallAdmittedEntryKind,
	NestedCallEntryKind,
	NestedCallOutcome,
	ReplyEntryKind,
	ResultEntryKind,
	StepSettledEntryKind,
	ToolActivityReplacement,
} from "./journal";

export type {
	BoundedPage,
	EntryDescriptor,
	EntryPage,
	SessionDescriptor,
	SessionFamilyHit,
	SessionFamilyPage,
	SessionListScope,
	SessionOrigin,
	SessionPage,
} from "./discovery";

import type {
	ActiveAssistantReasoningSnapshot,
	ActiveAssistantTextSnapshot,
	ActiveToolCallSnapshot,
	BackgroundCallSnapshot,
} from "./active-snapshots";
import type { NeedsYouSets } from "./counted-label";
import type { ModelCallOperation, ModelCallOutcome } from "./model-call";
import type {
	InputSourceAttribution,
	PendingInputEntryKind,
	PendingInputSnapshot,
} from "./pending-input";

export type {
	ActiveAssistantReasoningSnapshot,
	ActiveAssistantTextSnapshot,
	ActiveToolCallSnapshot,
	BackgroundCallSnapshot,
} from "./active-snapshots";
export type { CompactionSnapshot, CompactionSummarySnapshot } from "./compaction-snapshot";
export type { ModelCallOperation, ModelCallOutcome } from "./model-call";
export type { InputSourceAttribution, PendingInputSnapshot, ReturnedInput } from "./pending-input";

import type { ExtensionFailureEntry } from "./extension-failure";
import type { BuildChangedEntry, RequestManifestEntry } from "./host-records";
import type { ToolOfferEntry } from "./tool-offer";
import type { TurnExecutionEntry, TurnLifecycle } from "./turn-lifecycle";

export type { TurnLifecycle } from "./turn-lifecycle";

import type { MaterializedInput } from "../primitives/assets";
import type { JsonValue } from "../primitives/json";
import type { ProtocolMessage } from "../primitives/messages";
import type { SkillReference } from "../primitives/skill-reference";
import type { ProtocolValue } from "../primitives/values";
import type { WorkspaceRef } from "../primitives/workspace";
import type { PendingUiInteraction, UiSurfaceState } from "../ui";
import type {
	BackgroundCallStatus,
	SessionEvent,
	ToolOutcomeStatus,
	ToolResultCut,
} from "./events";
import type { MessageContext } from "./message-context";
import type { ToolActivityFact, ToolActivityStatus } from "./tool-activity";

export type SessionId = string;
export type EntryId = string;
export type AttachmentId = string;
export type SessionPageCursor = string;
export type EntryPageCursor = string;
export type EventCursor = string;
export type StreamId = string;

/**
 * One stored output: the Session that stored it and its Session-local id (`c21`), which together
 * read as `output://<ownerSessionId>/<outputId>`. Projections copy it from the durable record that
 * names it, so an inherited output keeps its original owner; it is never inferred from the attached
 * Session or from a call id.
 */
export interface StoredOutputRef {
	readonly ownerSessionId: SessionId;
	readonly outputId: string;
}

export interface EntryAnchor {
	readonly sessionId: SessionId;
	readonly entryId: EntryId;
}

// Why a turn ended. This is the single definition of the stop-cause
// vocabulary: agent-core aliases it as `TurnStopCause` and owns when each
// cause is produced; the wire only transports it.
export type SessionStopCause =
	| "completed" // final step stopped with "stop" and no tool continuation
	| "toolTerminate" // step.toolTerminate === true (unanimous tool-batch termination)
	| "stopRequested" // onStepBoundary returned { stop: true } at a pre-step boundary (steer-to-stop)
	| "maxSteps" // step ceiling reached with the model still asking for tools
	| "budgetExceeded" // accumulated known cost crossed maxCostUsd
	| "unknownCost" // unknown-cost policy stopped after a step
	| "answerExhausted" // configured typed-answer repair budget was exhausted
	| "overflow" // overflow policy ended the turn (incl. silent/length-stop overflow)
	| "error" // a step resolved stopReason "error" (non-overflow)
	| "aborted" // abort signal fired (mid-step or between steps)
	| "branched"; // a branch closed the turn it inherited unfinished, in the branch's own log

/** Why a context compaction ran: automatically, on request, or to recover a context overflow. */
export type CompactionReason = "auto" | "manual" | "overflow";

export interface ProtocolUsage {
	readonly input: number | null;
	readonly output: number | null;
	readonly reasoning: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	readonly total: number | null;
}

/** One model of a fallback chain: a canonical model reference and an optional thinking level. */
export interface ModelChoice {
	readonly model: string;
	readonly thinking?: string;
}

export interface SessionConfig {
	/** Absent for a Session created before a model was chosen; input is refused until it has one. */
	readonly model?: string;
	readonly system?: string | readonly string[];
	readonly policy?: ProtocolValue;
	readonly toolExecution?: ProtocolValue;
	readonly call?: ProtocolValue;
	/** Models a turn falls back through, in order, after `model`. */
	readonly fallbacks?: readonly ModelChoice[];
	/** The account each provider's steps use, by provider id; a pinned provider never moves. */
	readonly accountPins?: Readonly<Record<string, string>>;
}

export interface SessionConfigPatch {
	readonly model?: string;
	readonly system?: string | readonly string[];
	readonly policy?: ProtocolValue;
	readonly toolExecution?: ProtocolValue;
	readonly call?: ProtocolValue;
	/** Replaces the whole chain tail; an empty list clears it. */
	readonly fallbacks?: readonly ModelChoice[];
	/** Replaces the whole pin map; an empty map clears it. */
	readonly accountPins?: Readonly<Record<string, string>>;
}

interface SessionEntryBase {
	readonly id: EntryId;
	readonly parentId: EntryId | null;
	readonly timestamp: string;
	readonly v: number;
	/** Validated late activity, anchored to an exact durable call occurrence. */
	readonly toolActivityReplacements?: readonly ToolActivityReplacement[];
}

/**
 * What a Session entry adds to its identity, one variant per `kind`. Named on its own so that
 * {@link SessionEntryKind} indexes the variants alone: through the intersection with the base, the
 * schema generator loses the string constraint of the kind.
 */
type SessionEntryVariant =
	| ReplyEntryKind
	| ResultEntryKind
	| NestedCallEntryKind
	| CallAdmittedEntryKind
	| AttemptEntryKind
	| StepSettledEntryKind
	| {
			readonly kind: "state";
			readonly version: 1;
			/** Bounded serialized state records; not a state mutation API. */
			readonly changes: ProtocolValue;
	  }
	| {
			readonly kind: "session";
			readonly config: SessionConfig;
			readonly parent?: EntryAnchor;
			readonly workspace?: WorkspaceRef;
			readonly origin?: SessionOrigin;
	  }
	| {
			readonly kind: "message";
			/** Immediate acceptance; deferred deliveries instead link their pending carrier. */
			readonly source?: InputSourceAttribution;
			readonly message: ProtocolMessage;
			/**
			 * The message as stored, which is what the model reads, when `message` presents it
			 * differently: a message with Asset inputs presents asset parts in place of the locator
			 * text the Session appended. Absent when the two are the same.
			 */
			readonly modelMessage?: ProtocolMessage;
			readonly skillReference?: SkillReference;
			/** Ranges of the text the host added at delivery (context blocks); absent when none. */
			readonly context?: MessageContext;
			/** Correlated accepted announcement; absent for ordinary messages. */
			readonly announcementEntryId?: EntryId;
			/** Durable pending input delivered by this message, for stable frontend identity. */
			readonly pendingEntryId?: EntryId;
			/** Presentation policy of a delivered announcement or wake; `false` hides it from transcripts only. */
			readonly display?: boolean;
			/** The durable wake this message delivers (a report's `call_end`); absent otherwise. */
			readonly wakeEntryId?: EntryId;
			/** Present when the message delivers a background call's report. */
			readonly report?: ReportFacts;
			/** The turn that admitted this input mid-turn; absent for opening and older inputs. */
			readonly turnId?: string;
	  }
	| {
			readonly kind: "step";
			/** Origin facts; absent on older entries. */
			readonly model?: string;
			readonly synthesizedResponse?: boolean;
			readonly responseMessages: readonly ProtocolMessage[];
			readonly usage: ProtocolUsage;
			readonly stopReason: string;
			/** The whole model call, reasoning, text and tool input included. */
			readonly durationMs?: number;
			/** Each nonempty reasoning part's observed time, in order; absent when unobserved. */
			readonly reasoningDurationsMs?: readonly number[];
			/** Host wall spans by reasoning ordinal, including gaps until thought settlement. */
			readonly reasoningSpans?: readonly {
				readonly startedAt: number;
				readonly endedAt: number;
			}[];
			readonly toolDetails?: Readonly<Record<string, ProtocolValue>>;
			/** Outcome status per top-level call; absent on older entries, which imply it from `isError`. */
			readonly toolStatuses?: Readonly<Record<string, ToolOutcomeStatus>>;
			/** Host-only observed execution times by exact call id, including nested calls. */
			readonly toolDurations?: {
				readonly version: 1;
				readonly durationsMs: Readonly<Record<string, number>>;
			};
			/** Model-boundary cut per top-level call whose result was cut. */
			readonly toolCuts?: Readonly<Record<string, ToolResultCut>>;
			/** Allocated output/report id (`c17`) per top-level or nested tool call id. */
			readonly callIds?: Readonly<Record<string, string>>;
			/** The stored output of each call `callIds` names, by the same tool call id. */
			readonly storedOutputs?: Readonly<Record<string, StoredOutputRef>>;
			/**
			 * What this step's model received in place of each stored message it was the first step
			 * to receive, by message entry id, when asset materialization changed that message.
			 */
			readonly materializedInputs?: Readonly<Record<EntryId, MaterializedInput>>;
			/**
			 * Facts replacing the ones a call's `tool_started` entry recorded, by tool call id, when
			 * a value registered while the call ran changed them. Each list replaces the call's facts.
			 */
			readonly toolActivity?: Readonly<Record<string, readonly ToolActivityFact[]>>;
	  }
	| {
			readonly kind: "tool_started";
			readonly calls: readonly {
				readonly toolCallId: string;
				/** Canonical declaration id; absent on older compatible entries. */
				readonly toolId?: string;
				readonly toolName: string;
				readonly effectClass: "pure" | "idempotent" | "external";
				/** Bounded declaration-classified facts; absent on older entries. */
				readonly activity?: readonly ToolActivityFact[];
				/** Parent tool call id when this call is an inner dispatch (additive). */
				readonly parent?: string;
				/** The id of the host target the call ran on; absent for the default target (additive). */
				readonly target?: string;
				/** Session ids created by this call; discovery links only (additive). */
				readonly childSessionIds?: readonly SessionId[];
			}[];
	  }
	| TurnExecutionEntry
	| {
			/**
			 * Legacy end-only turn record with stored totals and back-links. New logs write
			 * `turn_started`/`turn_ended` instead; readers keep this shape.
			 */
			readonly kind: "turn";
			readonly turnId?: string;
			readonly stopCause: SessionStopCause;
			readonly usage: ProtocolUsage;
			readonly costUsd: number;
			/** Absent on older entries; false means a known subtotal only. */
			readonly costComplete?: boolean;
			readonly errorMessage?: string;
			/** The model failure kind of a turn that ended in a model error, such as `quota`. */
			readonly failureKind?: string;
			readonly stepEntryIds?: readonly string[];
			readonly stepIds?: readonly string[];
			readonly interrupted?: boolean;
			readonly inputEntryIds?: readonly string[];
			readonly executionUnknown?: boolean;
			readonly possiblyDuplicatedExternalEffects?: boolean;
	  }
	| {
			/** A tool call moved to the background. */
			readonly kind: "background_call";
			readonly callId: string;
			/** The call's stored output, when its release allocated one. */
			readonly storedOutput?: StoredOutputRef;
			readonly toolCallId: string;
			readonly toolName: string;
			readonly toolId?: string;
			readonly parent?: string;
			/** The id of the host target the call runs on; absent for the default target (additive). */
			readonly target?: string;
			readonly service: boolean;
			readonly startedAt: number;
			readonly activity?: ToolActivityFact;
			/** The durable reply, nested_call or legacy tool_started occurrence this call belongs to. */
			readonly toolStartedEntryId?: EntryId;
			/**
			 * Nested calls that settled before the release, in start order, with their terminal
			 * status. The release replaces the call's result, their only other record.
			 */
			readonly nestedOutcomes?: readonly NestedCallOutcome[];
	  }
	| {
			/** A background call ended. `lost` carries neither duration nor outcome. */
			readonly kind: "call_end";
			readonly activityKind?: string;
			readonly callId: string;
			/** The call's stored output, as its `background_call` recorded it. */
			readonly storedOutput?: StoredOutputRef;
			/**
			 * Wire only, never stored: the forms of the released call as this end settled it, with
			 * `result.forms`' meaning of `null`.
			 */
			readonly forms?: JsonValue | null;
			/**
			 * Wire only, never stored: the forms of the nested calls under the released call that
			 * settled before the release or before this end, keyed like `nestedOutcomes` by provider
			 * call id and with `result.toolForms`' meaning (additive).
			 */
			readonly toolForms?: Readonly<Record<string, JsonValue | null>>;
			readonly status: BackgroundCallStatus;
			readonly durationMs?: number;
			/** The finalized outcome, present only when the end was observed. */
			readonly outcome?: {
				readonly content: ProtocolValue;
				readonly isError: boolean;
				/** Opaque tool details; generic protocol code never interprets them. */
				readonly details?: ProtocolValue;
			};
			/**
			 * Nested calls that were still running at the release and settled before the call
			 * ended, in start order, with their terminal status (additive).
			 */
			readonly nestedOutcomes?: readonly NestedCallOutcome[];
	  }
	| {
			/**
			 * A child Session a tool call linked, which may be written after the call returned.
			 * Clients add it to the call's `childSessionIds` (additive).
			 */
			readonly kind: "tool_link";
			/** The durable reply, nested_call or legacy tool_started occurrence of the call. */
			readonly toolStartedEntryId: EntryId;
			readonly toolCallId: string;
			readonly childSessionId: SessionId;
			/** What the tool calls the child, such as an agent's task label. */
			readonly label?: string;
			/** What kind of child it is, such as an agent's role; kept apart from `label`. */
			readonly role?: string;
	  }
	| {
			/**
			 * The state of the work behind one activity fact of a tool call, such as one agent of an
			 * `agent` call, which may change after the call returned. The latest entry for a fact
			 * is its state; a fact without one has not begun.
			 */
			readonly kind: "tool_activity_state";
			/** The durable reply, nested_call or legacy tool_started occurrence of the call. */
			readonly toolStartedEntryId: EntryId;
			readonly toolCallId: string;
			/** The fact's index in the call's activity facts. */
			readonly fact: number;
			readonly status: ToolActivityStatus;
			/** The child Session doing the work, once it has one. */
			readonly childSessionId?: SessionId;
			/** The report of this fact’s work, distinct from the aggregate call’s report. */
			readonly reportCallId?: string;
			/** How long the work ran, once it ended. */
			readonly durationMs?: number;
	  }
	| { readonly kind: "tool_catalog"; readonly catalogId: string; readonly revision: number }
	| ToolOfferEntry
	| { readonly kind: "update"; readonly patch: SessionConfigPatch }
	| PendingInputEntryKind
	| {
			readonly kind: "wake_terminal";
			readonly wakeEntryId: string;
			readonly terminal: {
				readonly type: "aborted";
				readonly stopCause: "aborted";
			};
	  }
	| {
			/**
			 * A context summary: from here on the model receives `summaryMessage` in place of the
			 * history it replaces. Earlier entries stay in the log and the transcript. A context
			 * edit's summary replaces everything through `throughEntryId`; no entry is kept inside it.
			 */
			readonly kind: "compaction";
			readonly version: number;
			/** The summary the model wrote, raw Markdown. */
			readonly summary: string;
			/**
			 * The summary exactly as the model receives it in place of the compacted history.
			 * The server produces it; clients show it and never rebuild it from `summary`.
			 */
			readonly summaryMessage: string;
			/** The instruction message appended to the summary request, as delivered. */
			readonly instruction: string;
			/** First entry still sent verbatim after the summary; `null` when none is kept, and for a context edit. */
			readonly firstKeptEntryId: EntryId | null;
			/** The last entry of the compacted history; a kept tail ends here. */
			readonly throughEntryId: EntryId;
			readonly reason: CompactionReason;
			/** Manual focus text, verbatim. */
			readonly focus?: string;
			/** The model that wrote the summary. */
			readonly model: string;
			/** Required sections the accepted summary lacks; absent when it has them all. */
			readonly missingSections?: readonly string[];
			/** Usage of the summary request. */
			readonly usage: ProtocolUsage;
			/** `null` when unknown. */
			readonly costUsd: number | null;
			/** The last measured context before compaction; `null` when none was measured. */
			readonly tokensBefore: number | null;
			/** Estimated tokens of the request after compaction. */
			readonly tokensAfter: number;
			readonly durationMs: number;
			/** The turn whose automatic or overflow compaction this is; absent for manual ones. */
			readonly turnId?: string;
	  }
	| {
			/**
			 * Accounting for one model call an extension made through the host, such as a
			 * `ctx.ai.generate` step. Written only once the call reached the provider; never part
			 * of model history. Session cost includes `costUsd`.
			 */
			readonly kind: "model_call";
			readonly version: number;
			/** The calling extension. */
			readonly ext: string;
			readonly operation: ModelCallOperation;
			/** The canonical model reference the call used. */
			readonly model: string;
			readonly outcome: ModelCallOutcome;
			/** Absent when the provider reported none, such as for an aborted call. */
			readonly usage?: ProtocolUsage;
			/** The tool call the extension made the model call inside, when it did. */
			readonly toolCallId?: string;
			/** `null` when unknown. */
			readonly costUsd: number | null;
	  }
	| ExtensionFailureEntry
	| BuildChangedEntry
	| RequestManifestEntry
	| {
			readonly kind: "extension";
			readonly ext: string;
			readonly entryType: string;
			readonly version: number;
			readonly data: JsonValue;
	  };

/** The `kind` of every entry a Session shows. */
export type SessionEntryKind = SessionEntryVariant["kind"];

export type SessionEntry = SessionEntryBase & SessionEntryVariant;

/**
 * Facts identifying a projected message as a report, so clients render it without parsing the
 * model-visible text: a background call's report, or an extension report about a call of its
 * own. Killed calls have no report.
 */
export interface ReportFacts {
	/** Owner of an extension report, retained for extension-declared presentation without call correlation. */
	readonly extensionId?: string;
	/** First canonical activity kind of the reported call; open to future kinds. Absent means unknown. */
	readonly activityKind?: string;
	readonly callId: string;
	/** The reported background call's stored output, as its `call_end` recorded it. */
	readonly storedOutput?: StoredOutputRef;
	readonly toolName: string;
	/** The reported call's canonical tool id, when its release recorded one. */
	readonly toolId?: string;
	readonly status: BackgroundCallStatus | "info";
	/** Absent for `lost`. */
	readonly durationMs?: number;
	/** The result's model-boundary cut; its line index counts from the result, after the header line. */
	readonly cut?: ToolResultCut;
	/** The model's id of the reported call, when an extension report names it. */
	readonly toolCallId?: string;
	/**
	 * Set when the report is the call's own background end (its `call_end`), absent for an
	 * extension's report about the call. A released call that starts work going on apart, such as
	 * an `agent` call, ends before that work reports.
	 */
	readonly callEnd?: true;
}

/** The longest Session name, in Unicode code points. */
export const SESSION_NAME_MAX_LENGTH = 120;

/** The active model step retry in the attachment snapshot: its `step_retry` without `type`. */
export type StepRetrySnapshot = Omit<
	Extract<SessionEvent, { readonly type: "step_retry" }>,
	"type"
>;

/** `waiting`: no turn runs or is queued, but a non-service background call is live. */
export type SessionState = "busy" | "waiting" | "idle";

/** A recent Session error; its `id` matches `session_error.id`, independent of event envelopes. */
export interface SessionErrorSnapshot {
	readonly id: string;
	/** Masked first, then bounded to 4096 UTF-16 code units, truncation marker included. */
	readonly message: string;
	/** Held before the current turn started; that turn's end removes it. */
	readonly clearsAtTurnEnd?: true;
}

export interface LiveStateSnapshot {
	readonly turnLifecycle?: TurnLifecycle;
	/** Session-level cancel-only recovery barrier, independent of root/private turn ownership. */
	readonly waitCancellable?: boolean;
	readonly state: SessionState;
	/**
	 * What the Session and the Sessions it created need from the user, beside `state`, captured with
	 * the cursor. Omitted by older producers; absent means both sets are empty.
	 */
	readonly needsYou?: NeedsYouSets;
	readonly pendingSteerCount: number;
	readonly pendingFollowupCount: number;
	/** Pending user input in submission order. Omitted by older producers; absent means none. */
	readonly pendingInputs?: readonly PendingInputSnapshot[];
	readonly assistantText: readonly ActiveAssistantTextSnapshot[];
	/** Reasoning-local ordinals; omitted by older recovery producers. */
	readonly assistantReasoning?: readonly ActiveAssistantReasoningSnapshot[];
	readonly toolActivity: readonly ActiveToolCallSnapshot[];
	/**
	 * Every live background call, services included, in start order. Captured
	 * with the cursor. Omitted by older producers; absent means none.
	 */
	readonly backgroundCalls?: readonly BackgroundCallSnapshot[];
	/**
	 * The latest `step_retry` until the next `step_end` or `turn_end`, so a client attaching
	 * while a step waits to retry shows the notice. Omitted when none, and by older producers.
	 */
	readonly stepRetry?: StepRetrySnapshot;
	/**
	 * The running compaction from `compaction_start` until `compaction_end`, so a client attaching
	 * mid-compaction shows its progress. Omitted when none, and by older producers.
	 */
	readonly compaction?: CompactionSnapshot;
	/** Present while user input waits on delivery-time preparation; omitted when none. */
	readonly preparingInput?: true;
	/**
	 * The number of the Session's open items, captured with the cursor. A client pages
	 * `items.list` for the items themselves and knows its list is complete at this count. Omitted
	 * by older producers, which have no items.
	 */
	readonly openItemCount?: number;
	/** At most 8 recent errors, oldest first. Absent means none; replaces the client's held list. */
	readonly sessionErrors?: readonly SessionErrorSnapshot[];
	/**
	 * Error state includes events through this position. Replay at or before it still folds other
	 * domains, but cannot add errors or reapply their turn-boundary clearing. Absent in older snapshots.
	 */
	readonly sessionErrorsThrough?: { readonly streamId: StreamId; readonly sequence: number };
}

export interface AttachmentSnapshot {
	readonly attachmentId: AttachmentId;
	/** Granted capability strings; future servers may grant unknown ones. */
	readonly capabilities: readonly string[];
	readonly renderers: readonly string[];
	readonly session: SessionDescriptor;
	readonly liveState: LiveStateSnapshot;
	readonly ui: {
		readonly surfaces: readonly UiSurfaceState[];
		readonly pendingInteractions: readonly PendingUiInteraction[];
	};
	readonly cursor: EventCursor;
	/** The collections the host serves for this attachment; absent means none (older hosts, previews). */
	readonly collections?: readonly CollectionId[];
}
