import type { ProtocolMessage } from "../primitives/messages";
import type { SkillReference } from "../primitives/skill-reference";
import type { EntryId, ReportFacts } from "./session";

/** Attribution only: extension payload and dedupe state remain host-owned, never preview data. */
export interface InputSourceAttribution {
	readonly kind: "extension";
	readonly ext: string;
	readonly entryType: string;
}

/** The journal entries of pending input: recorded before delivery, and ended undelivered. */
export type PendingInputEntryKind =
	| {
			/** Input recorded before delivery. The live list is `LiveStateSnapshot.pendingInputs`. */
			readonly kind: "pending_input";
			/** Full presentation message; absent from older producers' identity-only entries. */
			readonly message?: ProtocolMessage;
			readonly skillReference?: SkillReference;
			readonly source?: InputSourceAttribution;
			/**
			 * Present when the input will deliver a report: the message that delivers it carries the
			 * same facts, so a frontend presents it as a report before and after delivery.
			 */
			readonly report?: ReportFacts;
	  }
	| {
			/** Pending input that left the Session undelivered. */
			readonly kind: "pending_input_end";
			/** A pending record, or an undelivered legacy announcement acceptance. */
			readonly pendingEntryId: EntryId;
			readonly reason: "withdrawn" | "discarded";
	  };

/**
 * Input the Session handed back by value: recovered after a restart, or sent by a host acting for
 * the user, so no `session.send` of the receiving frontend settles it.
 */
export interface ReturnedInput {
	/** The full text the sender wrote, without Asset locators. */
	readonly text: string;
	/**
	 * Its place in the Session's submission order: an opaque number that increases for as long as
	 * the Session exists, across reopens included. A
	 * `not_delivered` failure of the frontend's own `session.send` carries the same number in
	 * `details.sequence`, so the frontend orders what it gets back across both.
	 */
	readonly sequence: number;
	/**
	 * The skill the input invoked. Its text is that request, so the frontend sends the text again
	 * with this reference to submit it as the same skill request.
	 */
	readonly skillReference?: SkillReference;
}

/** Shared waiting input, including extension sends and input awaiting fresh admission. */
export interface PendingInputSnapshot {
	readonly source?: InputSourceAttribution;
	/** Its durable waiting identity: a pending entry, or an older extension acceptance. */
	readonly id: EntryId;
	/**
	 * `steer` while it waits for, or was taken by, a step boundary of the running turn; `queue` when
	 * it starts the next turn, including a steer that missed its turn and input recovered on resume.
	 */
	readonly delivery: "steer" | "queue";
	/** The `inputId` its sender gave it in `session.send`; absent when none was given. */
	readonly inputId?: string;
	/** Its user-visible text without Asset locators, cut to the first 1,000 characters. */
	readonly preview: string;
}
