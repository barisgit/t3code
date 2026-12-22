import type { Failure } from "@repo/data";
import { machine } from "@repo/fold";
import type { CallStatus } from "@repo/session-model";
import type { ShortStop } from "./view-types";

// The transcript's concepts as declared machines: an input, a run and a tool Call. Each holder keeps
// its phase as a tagged union whose tag is a state of its machine, and the fold moves it only
// through the table. An event a phase does not allow leaves the phase as it was, marked degraded.

/**
 * An input in the inbox: `pending` until a run takes it; then it opens its own `turn`, is joined by
 * the run going as a `steered` input, or is `withdrawn` before any run took it. Its own run
 * consuming it (`consume`) keeps it a turn.
 */
export const inputMachine = machine<InputPhase["state"], InputEvent>("input", {
	pending: { start: "turn", join: "steered", withdraw: "withdrawn" },
	turn: { consume: "turn" },
	steered: {},
	withdrawn: {},
});

export type InputPhase =
	| { readonly state: "pending" }
	| { readonly state: "turn" }
	/** `into`: the item of the run that joined it. */
	| { readonly state: "steered"; readonly into: string }
	| { readonly state: "withdrawn" };

export type InputEvent = "start" | "join" | "withdraw" | "consume";

/**
 * A run of an inbox item, from its `run.start`: `open` while it runs or waits, `held` after the
 * Session held it (`run.held`) until `run.resume`, `ended` at `run.end`. Its `output`, written with
 * its end, gives the outcome of the ended run.
 */
export const runMachine = machine<RunPhase["state"], RunEvent>("run", {
	open: { wait: "open", yield: "open", resume: "open", hold: "held", end: "ended" },
	held: { resume: "open", end: "ended" },
	ended: { output: "ended" },
});

/** How a run ended, from its `output` envelope. */
export type Outcome =
	| { readonly state: "done" }
	| { readonly state: "failed"; readonly failure: Failure; readonly stop?: ShortStop };

export type RunPhase =
	| { readonly state: "open" }
	| { readonly state: "held" }
	| { readonly state: "ended"; readonly outcome?: Outcome };

export type RunEvent = "wait" | "yield" | "resume" | "hold" | "end" | "output";

/**
 * A Call's status as the kernel derives it (`CallStatus`), each event named by the status it moves
 * to. `unknown` is not final: an unknown Call's resolution arrives later. A yield, a hand-off or a
 * detach moves no status, and a record of the status it is in is no move.
 */
export const callMachine = machine<CallStatus, CallStatus>("call", {
	running: {
		waiting: "waiting",
		done: "done",
		failed: "failed",
		cancelled: "cancelled",
		unknown: "unknown",
	},
	waiting: { done: "done", failed: "failed", cancelled: "cancelled", unknown: "unknown" },
	unknown: { done: "done", failed: "failed", cancelled: "cancelled" },
	done: {},
	failed: {},
	cancelled: {},
});
