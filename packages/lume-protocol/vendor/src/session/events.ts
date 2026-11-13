import type { AccountMoveReason, ModelLimits, StepAccount } from "../primitives/accounts";
import type { AssetInputPart } from "../primitives/assets";
import type { ProtocolValue } from "../primitives/values";
import type { PendingUiInteraction, UiInteractionOutcome, UiSurfaceState } from "../ui";
import {
	isSessionEvent,
	isUnknownSessionEvent,
	taggedUnknownEvent,
} from "../wire/event-validation";
import type {
	ActiveAssistantReasoningSnapshot,
	ActiveAssistantTextSnapshot,
	AssistantPartRevision,
	ReasoningTiming,
} from "./active-snapshots";
import type { CountNoun, NeedsYouSets } from "./counted-label";
import type { ObservedItem, ObservedItemInputAnswer, ObservedItemOutcome } from "./items";
import type {
	CompactionReason,
	CompactionSummarySnapshot,
	EntryAnchor,
	EntryId,
	ModelChoice,
	PendingInputSnapshot,
	ProtocolUsage,
	ReturnedInput,
	SessionConfigPatch,
	SessionEntry,
	SessionId,
	SessionStopCause,
	StoredOutputRef,
	StreamId,
	TurnLifecycle,
} from "./session";
import type { ToolActivityFact, ToolProgressFact } from "./tool-activity";
import type { ToolFormsPayload } from "./tool-forms";

export type StepStopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface ProtocolTiming {
	readonly startedAt: number;
	readonly firstOutputAt?: number;
	readonly completedAt: number;
	readonly durationMs: number;
}

export interface AssistantTextSnapshotBounds {
	readonly bytesSeen: number;
	readonly retainedBytes: number;
	readonly omittedBytes: number;
}

/**
 * What an append event adds to a streamed part: the part's text is the held one, `offset` UTF-16
 * code units long, followed by `text`.
 */
export interface StreamAppend {
	/** Length of the text the append extends, in UTF-16 code units. */
	readonly offset: number;
	readonly text: string;
}

export type ToolOutcomeStatus =
	| "success"
	| "error"
	| "blocked"
	| "unhandled"
	| "aborted"
	| "invalid"
	// The call went to the background: its step observation closed, but the call
	// keeps running and its actual end is a later `call_end`. Not an error.
	| "background";

/** How a background call ended. Only `lost` has no duration. */
export type BackgroundCallStatus = "completed" | "failed" | "lost" | "killed";

export interface ToolSnapshotBounds {
	readonly bytesSeen?: number;
	readonly retainedBytes?: number;
	readonly omittedBytes?: number;
	readonly truncated?: boolean;
	readonly originalBytes?: number;
}

export type ToolInputTerminal = "complete" | "aborted" | "invalid" | "error";

/** A durable call occurrence; provider call ids alone may be reused within a Session. */
export interface ToolOccurrence {
	readonly toolStartedEntryId: string;
	readonly toolCallId: string;
}

export interface ExactToolIdentity {
	/** Provisional model response identity before a durable occurrence is available. */
	readonly responseId?: string;
	readonly toolStartedEntryId?: string;
	/** Exact executing parent; present only for nested calls. */
	readonly parentOccurrence?: ToolOccurrence;
	readonly toolCallId: string;
	readonly toolId: string;
	readonly toolName: string;
	readonly revision: number;
	readonly parent?: string;
	/**
	 * The id of the host target the call runs on, once its execution started; absent for the
	 * host's default target (additive).
	 */
	readonly target?: string;
	readonly childSessionIds?: readonly SessionId[];
}

export interface ToolOutcome {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: ProtocolValue;
	readonly status: ToolOutcomeStatus;
	readonly output: ProtocolValue;
	readonly details?: ProtocolValue;
	readonly isError: boolean;
	readonly inputTransformed?: true;
	readonly outputOverridden?: true;
	readonly blocked?: boolean;
	readonly terminate?: boolean;
	/**
	 * The tool could not learn how its work ended, such as a command whose connection dropped: it
	 * may have finished or may still be running. Present only on an error outcome (additive).
	 */
	readonly outcomeUnknown?: true;
	/**
	 * The call's id (`c41`) when it allocated one: the id naming its stored output and any report
	 * on it. A provider may reuse `toolCallId` within a Session; this names the call alone
	 * (additive).
	 */
	readonly callId?: string;
	/** The stored output the call allocated, present exactly when `callId` is (additive). */
	readonly storedOutput?: StoredOutputRef;
	readonly durationMs?: number;
	/**
	 * The media the call returned, as Asset references: a client shows them under the call's row as
	 * soon as it settles, before any result entry that holds them is written (additive).
	 */
	readonly media?: readonly AssetInputPart[];
}

/**
 * Where the model-boundary cut notice sits in a capped tool result and how much of the full
 * output it stands for. Clients use it to restate the cut for people without reading the
 * notice text.
 */
export interface ToolResultCut {
	readonly version: 1;
	/** Zero-based index of the notice line within the capped result text. */
	readonly noticeLine: number;
	/** Lines of the full output that the capped text does not contain. */
	readonly omittedLines: number;
}

// The one definition of the session event vocabulary: `SessionEventType` and the generated
// `SESSION_EVENT_TYPES` derive from it. Variant order is the published schemas' order and the listing
// order, except that `@vocabularyAfter <name>` on a variant's `type` lists it right after `<name>`
// (`scripts/event-projections.ts`). Line comments here stay out of the schema descriptions.
export type SessionEvent =
	| {
			readonly type: "tool_media_delivery";
			readonly entryId: string;
			readonly toolCallId: string;
			readonly model: string;
			readonly items: readonly {
				readonly ref: string;
				readonly mediaType: string;
				readonly name?: string;
				readonly delivery:
					| { readonly kind: "attached"; readonly placement: "tool-result" | "user-message" }
					| {
							readonly kind: "omitted";
							readonly code: string;
							readonly notice: string;
							/** Structured omission explanation; absent only on older producers. */
							readonly reason?: string;
					  };
			}[];
	  }
	| {
			readonly type: "session_start";
			readonly reason: "create" | "resume" | "branch";
			readonly sessionId: SessionId;
			readonly parent?: EntryAnchor;
	  }
	| { readonly type: "busy" }
	// No turn runs or is queued, but a non-service background call is live.
	| { readonly type: "waiting" }
	| { readonly type: "idle" }
	/** Both needs-you sets, whole, after either changes; they replace the client's held sets. */
	| {
			readonly type: "needs_you";
			readonly own: NeedsYouSets["own"];
			readonly tree: NeedsYouSets["tree"];
			readonly partial?: true;
	  }
	/** `id` matches the snapshot notice; omitted by older producers. */
	| { readonly type: "session_error"; readonly id?: string; readonly message: string }
	| { readonly type: "session_shutdown" }
	| { readonly type: "config_updated"; readonly patch: SessionConfigPatch }
	| { readonly type: "input_queued"; readonly delivery: "steer" | "queue" }
	/**
	 * User input is waiting on the host's delivery-time preparation (`active: true`) or no longer
	 * is. Every `true` is followed by one `false` before the delivery's `followup_delivered` or
	 * `steering_injected`.
	 */
	| { readonly type: "input_preparing"; readonly active: boolean }
	| {
			readonly type: "followup_delivered";
			readonly count: number;
			/** The turn this delivery opens; absent on older producers. */
			readonly turnId?: string;
			/** The `inputId`s of the delivered messages that had one, in order; absent when none did. */
			readonly inputIds?: readonly string[];
	  }
	| {
			readonly type: "queue_cleared";
			readonly dropped: number;
			/**
			 * Discarded input no `session.send` of the receiving frontend settles, which a resume
			 * recovered or a host sent for the user, in submission order.
			 */
			readonly returned?: readonly ReturnedInput[];
	  }
	| {
			/** The whole pending user-input list, after any change to it or to a delivery in it. */
			readonly type: "pending_inputs_changed";
			readonly inputs: readonly PendingInputSnapshot[];
	  }
	| {
			readonly type: "turn_lifecycle";
			readonly lifecycle: TurnLifecycle;
			/** Current Session recovery barrier, even when this lifecycle belongs to a private turn. */
			readonly waitCancellable?: boolean;
	  }
	| { readonly type: "turn_start"; readonly model: string }
	/**
	 * The provider's own reason for the model error that ended the turn `turnId` (the `turnId` of
	 * its `turn_ended` entry), delivered before that turn's `turn_end`. Masked and bounded by the
	 * host; live only, so it is never in an attachment snapshot or an entry, and a client shows it
	 * to its user, not to a model.
	 */
	| { readonly type: "turn_failure_detail"; readonly turnId: string; readonly detail: string }
	| { readonly type: "steering_injected"; readonly count: number }
	| {
			readonly type: "context_transformed";
			readonly stepIndex: number;
			readonly messagesIn: number;
			readonly messagesOut: number;
	  }
	| { readonly type: "step_start"; readonly stepIndex: number; readonly responseId?: string }
	// Same fields a reconnecting client recovers from the attachment live state.
	| ({ readonly type: "assistant_text_update" } & ActiveAssistantTextSnapshot)
	| ({ readonly type: "assistant_reasoning_update" } & ActiveAssistantReasoningSnapshot)
	// Sent instead of the update to attachments that asked for `streamAppends`.
	| ({ readonly type: "assistant_text_append" } & AssistantPartRevision & StreamAppend)
	| ({ readonly type: "assistant_reasoning_append" } & AssistantPartRevision &
			ReasoningTiming &
			StreamAppend)
	| ({ readonly type: "tool_input_start"; readonly stepIndex: number } & ExactToolIdentity)
	| ({
			readonly type: "tool_input_update";
			readonly stepIndex: number;
			readonly rawSnapshot: string;
			/** Best-effort parse of the possibly incomplete raw input; presentation only. */
			readonly parsedSnapshot?: ProtocolValue;
			readonly bounds: ToolSnapshotBounds;
			/**
			 * Provisional presentation facts classified from `parsedSnapshot` while input streams;
			 * replaced by the complete-input facts on `tool_input_end`. On every tool event, a list
			 * replaces the call's facts, an empty one included, and an absent field keeps them.
			 */
			readonly activity?: readonly ToolActivityFact[];
	  } & ExactToolIdentity)
	| ({
			/**
			 * Sent instead of `tool_input_update` to attachments that asked for `streamAppends`: the
			 * raw input is the call's held one followed by `text`.
			 */
			readonly type: "tool_input_append";
			readonly stepIndex: number;
			/** The parse of the extended raw input, present only when it changed; absent keeps the held one. */
			readonly parsedSnapshot?: ProtocolValue;
			readonly bounds: ToolSnapshotBounds;
			readonly activity?: readonly ToolActivityFact[];
	  } & StreamAppend &
			ExactToolIdentity)
	| ({
			readonly type: "tool_input_end";
			readonly stepIndex: number;
			readonly terminal: ToolInputTerminal;
			readonly input?: ProtocolValue;
			/** Facts of the complete input; absent unless `terminal` is `complete`. */
			readonly activity?: readonly ToolActivityFact[];
	  } & ExactToolIdentity)
	| ({
			readonly type: "tool_admitted";
			readonly stepIndex: number;
			readonly toolStartedEntryId: string;
			readonly input: ProtocolValue;
			readonly activity?: readonly ToolActivityFact[];
	  } & ExactToolIdentity)
	// Foreground ownership ended; this does not assert a tool outcome or end background work.
	| ({ readonly type: "tool_retired"; readonly stepIndex: number } & ExactToolIdentity)
	| ({
			readonly type: "tool_start";
			readonly stepIndex: number;
			readonly input: ProtocolValue;
			readonly activity?: readonly ToolActivityFact[];
			/**
			 * The call's Session-local id (`c17`), reserved before it started: the id its outcome,
			 * stored output and reports carry, and replay reads from the Step's `callIds`. Present
			 * from the start so a client can name a call that is still running. Absent when no id
			 * was reserved by then, as for a nested call, and from a peer below minor 6.
			 */
			readonly callId?: string;
	  } & ExactToolIdentity)
	| ({
			/** @vocabularyAfter tool_update */
			readonly type: "tool_link";
			readonly stepIndex: number;
			readonly childSessionIds: readonly SessionId[];
	  } & ExactToolIdentity)
	| ({
			readonly type: "tool_update";
			readonly stepIndex: number;
			readonly input: ProtocolValue;
			readonly partial: ProtocolValue;
			readonly bounds: ToolSnapshotBounds;
			readonly activity?: readonly ToolActivityFact[];
	  } & ExactToolIdentity)
	| ({
			readonly type: "tool_end";
			readonly stepIndex: number;
			readonly outcome: ToolOutcome;
			/**
			 * The call's tool-result output exactly as the model received it: the
			 * model-boundary capped output (or a released call's notice) in its
			 * result wrapper, e.g. `{ type: "text", value }`. It equals the
			 * `tool_result` part the step persists, so live and replayed
			 * presentation can show the same text. Absent for nested calls and
			 * terminals synthesized without a model result. `outcome.output` stays
			 * the full output, subject to the generic value bound.
			 */
			readonly result?: ProtocolValue;
			/** Present when `result` was cut at the model boundary. */
			readonly cut?: ToolResultCut;
			readonly activity?: readonly ToolActivityFact[];
	  } & ExactToolIdentity)
	| ({ /** @vocabularyAfter tool_end */ readonly type: "tool_forms" } & ToolFormsPayload)
	| {
			readonly type: "step_end";
			readonly stepIndex: number;
			readonly responseId?: string;
			/** The account whose credential served the attempt; absent when none was named. */
			readonly account?: StepAccount;
			readonly stopReason: StepStopReason;
			readonly text: string;
			readonly usage: ProtocolUsage;
			readonly costUsd: number;
			readonly timing: ProtocolTiming;
			readonly errorMessage?: string;
			readonly toolOutcomes: readonly ToolOutcome[];
	  }
	| {
			/**
			 * Follows the `step_end` of an attempt that failed for a transient reason and was
			 * discarded (never committed); the next step retries it after `delayMs`. `attempt`
			 * is the 1-based retry number of `maxRetries`. `failureKind` is the model failure
			 * classification, for example `stall` or `rate_limit`.
			 */
			readonly type: "step_retry";
			readonly stepIndex: number;
			readonly responseId: string;
			readonly attempt: number;
			readonly maxRetries: number;
			readonly delayMs: number;
			readonly errorMessage?: string;
			readonly failureKind?: string;
	  }
	| {
			/**
			 * Follows the `step_end` of an attempt that failed on `from` and was discarded (never
			 * committed); the next step runs on `to` at once, and the rest of the turn stays on it.
			 * `retries` counts the step retries spent so far, on every model the step visited. The next turn
			 * starts at the head of the chain again.
			 * Account routing also moves the chain, with the index of the attempt about to run; with no
			 * discarded attempt `responseId` is absent and `failureKind` is `quota` or `relogin_required`.
			 */
			readonly type: "model_fallback";
			readonly stepIndex: number;
			/** Absent when account routing moved the chain without invoking an attempt. */
			readonly responseId?: string;
			readonly from: ModelChoice;
			readonly to: ModelChoice;
			readonly failureKind: string;
			readonly errorMessage?: string;
			readonly retries: number;
	  }
	| {
			/**
			 * The next attempt of `model` uses account `to` of `providerId` instead of `from`, and the
			 * rest of the turn stays on it. With a `responseId`, the attempt it names failed on
			 * `from` (`reason` says how) and was discarded; without one the router moved the Session
			 * off its bound account. `stepIndex` is the attempt about to run, so it is one past the
			 * `step_end` a `responseId` names.
			 */
			readonly type: "account_switch";
			readonly stepIndex: number;
			readonly providerId: string;
			readonly model: string;
			readonly from: string;
			readonly to: string;
			readonly reason: AccountMoveReason;
			readonly responseId?: string;
	  }
	| {
			/**
			 * A context compaction began. Exactly one `compaction_end` follows. Inside a turn it sits
			 * between step envelopes; a manual compaction runs between `busy` and `idle`/`waiting`.
			 */
			readonly type: "compaction_start";
			readonly reason: CompactionReason;
			readonly entryId?: EntryId;
	  }
	| {
			/** Replace the matching running summary; no durable checkpoint is implied. */
			readonly type: "compaction_summary_update";
			readonly entryId: EntryId;
			readonly summary: CompactionSummarySnapshot;
	  }
	| {
			/** Follows the `entries_committed` of the compaction entry `entryId`. */
			readonly type: "compaction_end";
			readonly outcome: "completed";
			readonly entryId: EntryId;
	  }
	| {
			/** No checkpoint was written; the request continues uncompacted. */
			readonly type: "compaction_end";
			readonly outcome: "failed";
			readonly errorMessage: string;
	  }
	| { readonly type: "compaction_end"; readonly outcome: "aborted" }
	| {
			readonly type: "turn_end";
			readonly stopCause: SessionStopCause;
			readonly finalText: string;
			readonly usage: ProtocolUsage;
			readonly costUsd: number;
			/** Absent on older producers; false means a known subtotal only. */
			readonly costComplete?: boolean;
			readonly timing: ProtocolTiming;
			readonly errorMessage?: string;
			/**
			 * The model failure kind of a turn that ended in a model error, such as `quota` or
			 * `relogin_required`, as its `turn_ended` entry records it. Absent on older producers.
			 */
			readonly failureKind?: string;
			/** Set when account routing exhausted the model chain: the unusable accounts per model. */
			readonly limits?: readonly ModelLimits[];
			readonly overflow: boolean;
	  }
	| {
			/** A call went to the background; emitted after its `background_call` entry commits. */
			readonly type: "call_background";
			readonly callId: string;
			/** Exact foreground occurrence released; absent on older producers. */
			readonly toolStartedEntryId?: string;
			/** The call's stored output, from its `background_call` entry. */
			readonly storedOutput?: StoredOutputRef;
			readonly toolCallId: string;
			readonly toolName: string;
			readonly parent?: string;
			/** The id of the host target the call runs on; absent for the default target (additive). */
			readonly target?: string;
			readonly service: boolean;
			readonly startedAt: number;
			readonly activity?: ToolActivityFact;
			readonly progress?: ToolProgressFact;
			/** The call's tool's counting noun, as `BackgroundCallSnapshot.noun`. */
			readonly noun?: CountNoun;
	  }
	| {
			/**
			 * A background call reported new progress; emitted only after its `call_background`.
			 * @vocabularyAfter call_end
			 */
			readonly type: "call_progress";
			readonly callId: string;
			readonly toolCallId: string;
			readonly toolName: string;
			readonly progress: ToolProgressFact;
	  }
	| {
			/** A background call ended; emitted after its `call_end` entry commits. */
			readonly type: "call_end";
			readonly callId: string;
			/** The call's stored output, from its `call_end` entry. */
			readonly storedOutput?: StoredOutputRef;
			readonly toolCallId: string;
			readonly toolName: string;
			readonly status: BackgroundCallStatus;
			/** Absent only for `lost`. */
			readonly durationMs?: number;
	  }
	| {
			readonly type: "entries_committed";
			readonly anchor: EntryAnchor;
			readonly entry: SessionEntry;
	  }
	| {
			/** An item was stored; `item` is it as opened. Emitted after the entry is durable. */
			readonly type: "item_opened";
			readonly item: ObservedItem;
	  }
	| {
			/**
			 * An answer was stored that left the item open. `answers` are all the answers the item
			 * holds now, not only the ones this operation set, so applying it twice changes nothing.
			 */
			readonly type: "item_changed";
			readonly itemId: string;
			readonly answers: readonly ObservedItemInputAnswer[];
			readonly comment?: string;
	  }
	| {
			/**
			 * The item reached its terminal state, by answer, dismissal, withdrawal or cancellation.
			 * `outcome` is the recorded outcome, so a client that lost a race can show it.
			 */
			readonly type: "item_closed";
			readonly outcome: ObservedItemOutcome;
	  }
	/**
	 * The open items of the Session's tree may have changed: list its first `tree` page again.
	 * Sent at most once for the changes of one host tick, to the Session's attachments only;
	 * carries no values, and a change that left the page as it was still sends it.
	 */
	| { readonly type: "items_tree_changed"; readonly revision?: number }
	| { readonly type: "ui.surface.updated"; readonly surface: UiSurfaceState }
	| { readonly type: "ui.surface.closed"; readonly ext: string; readonly key: string }
	| { readonly type: "ui.request"; readonly request: PendingUiInteraction }
	| {
			readonly type: "ui.request.resolved";
			readonly requestId: string;
			readonly outcome: UiInteractionOutcome;
	  };

/** A known session event name; `SESSION_EVENT_TYPES` lists every one at runtime. */
export type SessionEventType = SessionEvent["type"];

export interface UnknownSessionEvent {
	readonly type: "unknown";
	readonly originalType: string;
	readonly payload?: ProtocolValue;
}

export type ObservedSessionEvent = SessionEvent | UnknownSessionEvent;

/**
 * Boundary normalization: map a decoded wire event of a possibly newer vocabulary onto the observed
 * union. A whole valid known event, or a valid tagged unknown one, passes through as the same object,
 * newer fields kept. Anything else, a future event or a known name whose payload does not match it,
 * becomes a tagged unknown event with the original name and the raw event as its payload (the
 * unavailable marker when JSON cannot represent it), so a name alone never narrows to a payload.
 * No getter runs: a `type` JSON encoding would not carry as an own enumerable string field becomes
 * the empty `originalType`.
 */
export function normalizeSessionEvent(raw: { readonly type: string }): ObservedSessionEvent {
	if (isSessionEvent(raw) || isUnknownSessionEvent(raw)) return raw;
	return taggedUnknownEvent(raw);
}

/** Narrow a possibly newer event before switching on the stable V1 payload union. */
export function isKnownSessionEvent(event: ObservedSessionEvent): event is SessionEvent {
	return event.type !== "unknown";
}

export interface SessionEventEnvelope<
	TEvent extends { readonly type: string } = ObservedSessionEvent,
> {
	readonly sessionId: SessionId;
	readonly streamId: StreamId;
	readonly sequence: number;
	readonly timestamp: string;
	readonly event: TEvent;
}
