import type { ModelLimits } from "../primitives/accounts";
import type { CountedLabel } from "./counted-label";
import type { SessionStopCause } from "./session";

/** UTF-8 declaration and lifecycle presentation bounds shared by runtime and transports. */
export const TURN_WAIT_LIMITS = {
	reasonBytes: 1_024,
	dependencyIdBytes: 256,
	dependencies: 256,
	/** Distinct reasons shown in a waiting lifecycle; later ones are omitted. */
	labels: 16,
} as const;

/** Additive turn facts, independent of the Session's busy/waiting/idle status. */
export interface TurnLifecycle {
	/** Versioned input linkage: durable consumed wakes and optional pending admission inputs. */
	readonly inputs?: {
		readonly v: 1;
		readonly wakeEntryIds: readonly string[];
		/**
		 * Durable explicit inputs that open this fresh turn, from queued admission until their
		 * delivery; never running-turn steering.
		 */
		readonly pendingEntryIds?: readonly string[];
	};
	readonly turnId: string;
	readonly state: "queued" | "running" | "waiting" | "done";
	readonly running: number;
	/**
	 * What the turn waits for, one label per reason in declaration order: the open waits of a
	 * reason add their counts and keep the forms of the first. A client shows them as given.
	 */
	readonly labels?: readonly CountedLabel[];
	/** Ordered prefix bounded by TURN_WAIT_LIMITS; complete identities remain in durable waits. */
	readonly dependencies?: readonly string[];
	/** True only for recovered waits that Session abort can close without a live continuation. */
	readonly cancellable?: boolean;
	readonly resumed?: boolean;
	readonly private?: boolean;
}

/**
 * Only fresh queue admission can replace another visible turn. Historical wait cleanup may emit
 * running or done; private turns never own the Session's public lifecycle.
 */
export function acceptsTurnLifecycle(
	current: Omit<TurnLifecycle, "inputs"> | undefined,
	incoming: Omit<TurnLifecycle, "inputs">,
): boolean {
	return (
		incoming.private !== true &&
		(current === undefined ||
			current.turnId === incoming.turnId ||
			(incoming.state === "queued" && incoming.resumed !== true))
	);
}

/**
 * The label a recorded wait shows. A version-1 wait recorded none, so its `reason` stands as the
 * noun phrase in both numbers, counted by its dependencies (an empty list counts as one): the
 * reason is shown as given and never interpreted.
 */
export function waitLabel(wait: {
	readonly reason: string;
	readonly dependencies: readonly string[];
	readonly label?: CountedLabel;
}): CountedLabel {
	return (
		wait.label ?? {
			count: Math.max(1, wait.dependencies.length),
			one: wait.reason,
			other: wait.reason,
		}
	);
}

/** Foreground wait closure, distinct from settlement of transferred background work. */
export type TurnWaitOutcome = "settled" | "detached" | "cancelled";

/** Versioned execution facts survive interruption without inventing unsaved step history. */
export type TurnExecutionEntry =
	| {
			/** The actual turn that consumed a committed input, including mid-turn reports. */
			readonly kind: "turn_input";
			readonly version: 1;
			readonly turnId: string;
			readonly inputEntryId: string;
	  }
	| {
			/**
			 * The user stopped the work the Session had unfinished here. `resumable: true` is a quit,
			 * which leaves the work to be offered on the next open; `false` is a final stop that closes
			 * it. Work started afterwards is unaffected.
			 */
			readonly kind: "stopped";
			readonly version: 1;
			readonly resumable: boolean;
	  }
	/** Legacy end of a private turn; `turn_ended` replaces it for new writes. */
	| { readonly kind: "turn_finished"; readonly version: 1; readonly turnId: string }
	| {
			/**
			 * Opens a turn. Its replies, results, attempts and mid-turn inputs link back by `turnId`;
			 * a start without a `turn_ended` is an unfinished turn.
			 */
			readonly kind: "turn_started";
			readonly version: 1;
			readonly turnId: string;
			readonly private: boolean;
			/** Opening inputs in delivery order; absent on older version-1 entries. */
			readonly inputEntryIds?: readonly string[];
			/** The model the turn began with; absent on entries written before turn records. */
			readonly model?: string;
			/** The thinking level the turn began with, when one was set. */
			readonly thinking?: string;
			/** The host-supplied role the turn ran as, when the host names one. */
			readonly role?: string;
	  }
	| {
			/** Closes the turn `turnId` names. Totals derive from the turn's replies and attempts. */
			readonly kind: "turn_ended";
			/** Version 2 adds `limits`; version 3 adds `text` and `private`. */
			readonly version: 1 | 2 | 3;
			readonly turnId: string;
			readonly stopCause: SessionStopCause;
			readonly errorMessage?: string;
			/** The model failure kind of a turn that ended in a model error, such as `quota`. */
			readonly failureKind?: string;
			/** Set when account routing exhausted the model chain: the unusable accounts per model. */
			readonly limits?: readonly ModelLimits[];
			/** The turn was closed after an interruption rather than by its own loop. */
			readonly interrupted?: true;
			/**
			 * Version 3: the turn's latest assistant text, omitted when it wrote none. A private turn
			 * records none.
			 */
			readonly text?: string;
			/** Version 3: the turn was private, so the Session's answer skips it. */
			readonly private?: true;
	  }
	| {
			readonly kind: "turn_wait";
			readonly betweenTurns?: boolean;
			/**
			 * Version 2 adds `label`, which the declarer supplies. A version-1 wait has none; a reader
			 * shows its `reason` as the noun phrase.
			 */
			readonly version: 1 | 2;
			readonly turnId: string;
			readonly reason: string;
			readonly label?: CountedLabel;
			readonly dependencies: readonly string[];
			readonly toolCallId?: string;
			/** The report whose delivery closes this wait; work naming it is owed while the wait is open. */
			readonly reportCallId?: string;
	  }
	| {
			readonly kind: "turn_wait_end";
			/** Missing in older version-1 entries means settled. Detachment transfers result ownership. */
			readonly outcome?: TurnWaitOutcome;
			readonly reportEntryId?: string;
			readonly version: 1;
			readonly turnId: string;
			readonly waitEntryId: string;
	  };
