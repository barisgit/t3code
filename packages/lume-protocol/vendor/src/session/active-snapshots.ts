import type { JsonValue } from "../primitives/json";
import type { ProtocolValue } from "../primitives/values";
import type { CountNoun } from "./counted-label";
import type { AssistantTextSnapshotBounds, ToolOccurrence, ToolSnapshotBounds } from "./events";
import type { SessionId, StoredOutputRef } from "./session";
import type { ToolActivityFact, ToolProgressFact } from "./tool-activity";

export interface ActiveToolCallSnapshot {
	readonly stepIndex: number;
	readonly responseId?: string;
	readonly toolStartedEntryId?: string;
	/** Exact executing parent; present only for nested calls. */
	readonly parentOccurrence?: ToolOccurrence;
	readonly toolCallId: string;
	readonly toolId: string;
	readonly toolName: string;
	readonly revision: number;
	readonly phase: "input" | "admitted" | "execution";
	/** The Session-local call id the call's `tool_start` carried (minor 6). */
	readonly callId?: string;
	readonly input?: ProtocolValue;
	readonly rawSnapshot?: string;
	readonly parsedSnapshot?: ProtocolValue;
	readonly partial?: ProtocolValue;
	readonly bounds?: ToolSnapshotBounds;
	readonly activity?: readonly ToolActivityFact[];
	readonly parent?: string;
	/** The id of the host target the call runs on, once its execution started. */
	readonly target?: string;
	readonly childSessionIds?: readonly SessionId[];
	/**
	 * The call's forms at the snapshot, as `tool_forms` carries them: `null` when its card now asks
	 * for the generic card, absent when no forms were sent for it.
	 */
	readonly forms?: JsonValue | null;
}

/** Which streamed part of a response an event is about, at which revision, and how it is bounded. */
export interface AssistantPartRevision {
	readonly stepIndex: number;
	readonly responseId: string;
	readonly contentIndex: number;
	readonly revision: number;
	readonly bounds: AssistantTextSnapshotBounds;
}

export interface ActiveAssistantTextSnapshot extends AssistantPartRevision {
	readonly textSnapshot: string;
}

/** When a reasoning part ran. */
export interface ReasoningTiming {
	/** The thinking time, present once the part ended. */
	readonly durationMs?: number;
	/** Epoch wall span; endedAt is present once the thought settles or another part starts. */
	readonly span?: { readonly startedAt: number; readonly endedAt?: number };
}

/** A reasoning part's snapshot; `durationMs` is its thinking time, present once it ended. */
export interface ActiveAssistantReasoningSnapshot
	extends ActiveAssistantTextSnapshot,
		ReasoningTiming {}

/** A live background call in the attachment snapshot. */
export interface BackgroundCallSnapshot {
	readonly callId: string;
	/** The call's stored output, as its `background_call` recorded it. */
	readonly storedOutput?: StoredOutputRef;
	readonly toolName: string;
	/** The id of the host target the call runs on; absent for the default target. */
	readonly target?: string;
	readonly service: boolean;
	readonly startedAt: number;
	readonly activity?: ToolActivityFact;
	/** The latest progress the call reported. Omitted by older producers. */
	readonly progress?: ToolProgressFact;
	/** What the call's tool calls its live calls when counted; absent: `DEFAULT_BACKGROUND_NOUN`. */
	readonly noun?: CountNoun;
}
