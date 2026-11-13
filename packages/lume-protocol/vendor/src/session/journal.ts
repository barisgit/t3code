import type { StepAccount } from "../primitives/accounts";
import type { AssetInputPart, MaterializedInput } from "../primitives/assets";
import type { JsonValue } from "../primitives/json";
import type { MessagePart, ProtocolMessage } from "../primitives/messages";
import type { AiTimingSummary } from "../primitives/timing";
import type { ProtocolValue } from "../primitives/values";
import type { ToolOccurrence, ToolOutcome, ToolOutcomeStatus, ToolResultCut } from "./events";
import type { ProtocolUsage, StoredOutputRef } from "./session";
import type { ToolActivityFact } from "./tool-activity";

/** Restart disposition declared by the tool, independent of its effect class. */
export type ToolRecovery = "rerun" | "unknown";

/** An occurrence is identified by its carrier entry id and toolCallId, never by name. */
export interface StartedCall {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly toolId?: string;
	readonly effectClass?: "pure" | "idempotent" | "external";
	readonly recovery?: ToolRecovery;
	readonly parent?: string;
	/** Exact parent of a nested call; absent on roots and legacy records. */
	readonly parentOccurrence?: ToolOccurrence;
	readonly target?: string;
	readonly activity?: readonly ToolActivityFact[];
}

/** Provider response committed before execution; its entry id is the step id. */
export interface ReplyEntryKind {
	readonly kind: "reply";
	/** Version 2 adds `account`; 3 adds call admission; 4 records changed tool receipts only. */
	readonly version: 1 | 2 | 3 | 4;
	readonly responseMessages: readonly ProtocolMessage[];
	readonly usage: ProtocolUsage;
	readonly stopReason: string;
	readonly model?: string;
	/** The account whose credential served the call; absent before version 2 or when none was named. */
	readonly account?: StepAccount;
	readonly synthesizedResponse?: boolean;
	/** Model assembly evidence; absent on older entries. */
	readonly timing?: AiTimingSummary;
	/** Read-only compatibility for pre-summary journal entries; no boundaries can be inferred. */
	readonly durationMs?: number;
	readonly reasoningDurationsMs?: readonly number[];
	readonly reasoningSpans?: readonly { readonly startedAt: number; readonly endedAt: number }[];
	/** Sparse receipt changes keyed by source entry; fold in append order, latest value wins. */
	readonly materializedInputs?: Readonly<Record<string, MaterializedInput>>;
	readonly inputEntryIds?: readonly string[];
	readonly calls: readonly (StartedCall & { readonly outputHandle?: StoredOutputRef })[];
	/** The turn this reply belongs to; absent on entries written before turn records. */
	readonly turnId?: string;
	/** Known cost of this model call; `null` when unknown, absent on older entries. */
	readonly costUsd?: number | null;
}

/** A nested call's terminal status, as a release or call end records it. */
export interface NestedCallOutcome {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly status: ToolOutcomeStatus;
	readonly isError: boolean;
	/** The nested call's stored output, as its record names it (additive). */
	readonly storedOutput?: StoredOutputRef;
}

/** One completed call; physical completion order does not change its call index. */
export interface ResultEntryKind {
	readonly kind: "result";
	readonly version: 1 | 2;
	readonly stepId: string;
	readonly toolCallId: string;
	readonly index: number;
	readonly content: Extract<MessagePart, { type: "tool_result" }>;
	/** Observed milliseconds for this call and its settled nested calls; absent means unknown. */
	readonly toolDurations?: {
		readonly version: 1;
		readonly durationsMs: Readonly<Record<string, number>>;
	};
	/** Host knows no outcome (for example after restart); error content is not evidence of failure. */
	readonly outcomeUnknown?: true;
	/** Settled nested outcomes owned by this result's exact subtree, including preparation. */
	readonly nestedOutcomes?: Readonly<
		Record<string, Pick<ToolOutcome, "status" | "isError" | "output" | "outcomeUnknown" | "media">>
	>;
	readonly status: ToolOutcomeStatus;
	readonly cut?: ToolResultCut;
	readonly media?: readonly AssetInputPart[];
	readonly toolDetails?: Readonly<Record<string, ProtocolValue>>;
	readonly callIds?: Readonly<Record<string, string>>;
	readonly storedOutputs?: Readonly<Record<string, StoredOutputRef>>;
	readonly toolActivity?: Readonly<Record<string, readonly ToolActivityFact[]>>;
	/**
	 * Wire only, never stored: the forms the call's tool declares for the call as this result
	 * settled it (see `tool_forms`), present when the tool declares a card; `null` when the card
	 * asks for the generic card. A released call's settled forms are on its `call_end`.
	 */
	readonly forms?: JsonValue | null;
	/**
	 * Wire only, never stored: the forms of the settled nested calls under this result, keyed
	 * like `nestedOutcomes` by their provider call id and with `forms`' meaning of `null`. A
	 * call id that two nested calls of the subtree share has no entry.
	 */
	readonly toolForms?: Readonly<Record<string, JsonValue | null>>;
	/** The turn this result belongs to; absent on entries written before turn records. */
	readonly turnId?: string;
}

/**
 * Closes a reply whose round settled with fewer results than calls (a tool hook stopped the round)
 * so replay admits the acknowledged messages it has. A rejected checkpoint never writes one.
 */
export interface StepSettledEntryKind {
	readonly kind: "step_settled";
	readonly version: 1;
	readonly turnId: string;
	readonly stepId: string;
}

/**
 * Inner occurrence committed before its executor starts. From version 2 it records the call's
 * position among its dispatcher's calls; version 3 also retains the call's input, which versions
 * 1 and 2 do not. The input is bounded as the input of a reply's call is.
 */
export type NestedCallEntryKind =
	| {
			readonly kind: "nested_call";
			readonly version: 1;
			readonly call: StartedCall;
	  }
	| {
			readonly kind: "nested_call";
			readonly version: 2;
			readonly call: StartedCall;
			/** The call's position among its dispatcher's calls, counting from 0 in dispatch order. */
			readonly dispatchIndex: number;
	  }
	| {
			readonly kind: "nested_call";
			readonly version: 3;
			readonly call: StartedCall;
			/** Absent when the call's dispatcher did not number it. */
			readonly dispatchIndex?: number;
			/** Absent when the call took no input or its input was not JSON. */
			readonly input?: ProtocolValue;
	  };

/**
 * A top-level call whose hooks and permission review passed, committed before its executor
 * starts. Internal: never a transcript row and never sent to a model.
 */
export interface CallAdmittedEntryKind {
	readonly kind: "call_admitted";
	readonly version: 1;
	/** `toolStartedEntryId` is the reply entry that carries the call. */
	readonly occurrence: ToolOccurrence;
}

/**
 * A billed model call the turn discarded (retry, model switch, overflow recovery). Outside model
 * history; turn totals derive from it alongside the turn's replies.
 */
export interface AttemptEntryKind {
	readonly kind: "attempt";
	/** Version 2 adds `account`. */
	readonly version: 1 | 2;
	readonly responseMessages: readonly ProtocolMessage[];
	readonly usage: ProtocolUsage;
	readonly stopReason: string;
	readonly model?: string;
	/** The account whose credential served the call; absent before version 2 or when none was named. */
	readonly account?: StepAccount;
	readonly failureKind?: string;
	readonly errorMessage?: string;
	/** Model assembly evidence; absent on older entries. */
	readonly timing?: AiTimingSummary;
	/** Read-only compatibility for pre-summary journal entries; no boundaries can be inferred. */
	readonly durationMs?: number;
	/** The turn this attempt belongs to; absent on entries written before turn records. */
	readonly turnId?: string;
	/** Known cost of this model call; `null` when unknown, absent on older entries. */
	readonly costUsd?: number | null;
}

/** Started facts shared by legacy and journal readers. */
export function startedCalls(entry: import("./session").SessionEntry): readonly StartedCall[] {
	if (entry.kind === "reply" || entry.kind === "tool_started") return entry.calls;
	if (entry.kind === "nested_call") return [entry.call];
	return [];
}

/** Whole activity replacement for an exact durable occurrence, including empty-array clearing. */
export interface ToolActivityReplacement {
	readonly toolStartedEntryId: string;
	readonly toolCallId: string;
	readonly activity: readonly ToolActivityFact[];
}
