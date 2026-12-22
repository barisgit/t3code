import type { Json, ToolResultData } from "@repo/data";

/** `steer` joins the running turn at its next step boundary; `queue` opens its own turn when idle. */
export type Delivery = "steer" | "queue";

export interface SendOptions {
	/** Default `queue`. A steer sent while idle opens a turn, as a queued item would. */
	readonly delivery?: Delivery;
	/** Unique in the Session for its lifetime: a second send with the key returns the first item. */
	readonly key?: string;
}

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
	 * caller's `focus` text verbatim.
	 */
	| { readonly kind: "compact"; readonly focus?: string }
);

/** Durable admission: the item is in the inbox. */
export interface Receipt {
	readonly id: string;
	readonly key: string;
	readonly delivery: Delivery;
	readonly duplicate: boolean;
}
