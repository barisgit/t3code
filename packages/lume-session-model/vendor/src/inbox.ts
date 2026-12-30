import type { Json, ToolResultData } from "@repo/data";

/** `steer` joins the running turn at its next step boundary; `queue` opens its own turn when idle. */
export type Delivery = "steer" | "queue";

export interface SendOptions {
	/** Default `queue`. A steer sent while idle opens a turn, as a queued item would. */
	readonly delivery?: Delivery;
	/** Unique in the Session for its lifetime: a second send with the key returns the first item. */
	readonly key?: string;
}

/** Display hints of one text of an input. Its ranges are half-open UTF-16 offsets into that text. */
export interface InputPresentation {
	/** The parent-issued opening task, not a human message. */
	readonly task?: true;
	/** The exact historical Call. The input may be shown without its original page. */
	readonly report?: { readonly record: string };
	/** Who the text is from, as a reader is shown it; absent for a person's. */
	readonly source?: string;
	/** What was added for the model, which a reader is not shown as the message. */
	readonly context?: readonly { readonly start: number; readonly end: number }[];
}

/**
 * Why a Session was asked to compact: `manual`, when absent, for a person or a program that wants
 * it now, `idle` because nobody is working in it.
 */
export type RequestedCompaction = "manual" | "idle";

/**
 * One durable inbox item. Every input, wait answer, late tool result and requested compaction
 * arrives here.
 */
export type InboxItem = {
	readonly id: string;
	readonly key: string;
	/**
	 * Who sent it, written by the base from where it came, never from model input: a person, an
	 * automation, an ancestor Session, an extension or the base. Only a person's input is a prompt.
	 */
	readonly from: string;
	readonly at: string;
	readonly status: "pending" | "consumed" | "withdrawn";
} & (
	| {
			readonly kind: "input";
			readonly delivery: Delivery;
			readonly input: Json;
			/** Display hints, one per text of `input`, from the code that sent it; none from a client. */
			readonly presentation?: readonly InputPresentation[];
			/** How it came (in process, a client connection, a source), whoever sent it. */
			readonly transport: string;
	  }
	| { readonly kind: "completion"; readonly wait: string; readonly value: Json }
	| {
			readonly kind: "result";
			/** The model's call id of a released Call (a report's tool Call's); a handed-off one's id. */
			readonly call: string;
			/** The Call's tool; empty for a Call that is no tool's. */
			readonly tool: string;
			/**
			 * The id of the released or handed-off Call whose result it is, as `calls({ id })` takes
			 * it.
			 */
			readonly record: string;
			readonly result: ToolResultData;
			/**
			 * The agent Session's projection of the result (`toModel`, mask, cap), recorded with the
			 * outcome while the tool was known. Absent for an outcome resolved from outside: the agent
			 * Session projects it as JSON through its boundary when it joins.
			 */
			readonly model?: string;
	  }
	/**
	 * A `compact()` request: run by the harness's compaction in its turn, like an input, with the
	 * caller's `focus` text and `reason` verbatim.
	 */
	| {
			readonly kind: "compact";
			readonly focus?: string;
			readonly reason?: RequestedCompaction;
	  }
);

/** Durable admission: the item is in the inbox. */
export interface Receipt {
	readonly id: string;
	readonly key: string;
	readonly delivery: Delivery;
	readonly duplicate: boolean;
}
