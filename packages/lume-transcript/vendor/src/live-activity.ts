import type { SessionEvent, SessionFold } from "@repo/session-model";

/** Latest observed live payloads, not a durable history or a reconstruction after a gap. */
export interface ActivityView {
	readonly item?: string;
	/** From live text or reasoning only; retries themselves carry no attempt ordinal. */
	readonly attempt?: { readonly step: number; readonly attempt: number };
	/** Number of retry notices this reader observed for this run, not total attempts. */
	readonly retries?: number;
	/** The observed delay instruction, with no inferred timestamp or deadline. */
	readonly retry?: Extract<SessionEvent, { readonly type: "retry" }>;
	readonly fallback?: Extract<SessionEvent, { readonly type: "fallback" }>;
}

/** Mutable fold owner; the public view is immutable and changes only with a relevant event. */
export interface ActivityState {
	view: ActivityView;
}

/**
 * A separate live fold over the existing Session stream. Use the existing watchSession with it,
 * beside the transcript watch. Nothing is restored: missed events stay missed, and catch-up
 * clears observations from an earlier connection. No text, timer or unbounded list is retained.
 */
export const liveActivity: SessionFold<ActivityState> = {
	name: "live-activity",
	version: 1,
	types: ["retry", "fallback", "text", "reasoning", "step", "entry", "status"],
	initial: () => ({ view: {} }),
	step(state, event) {
		const before = state.view;
		switch (event.type) {
			case "caught-up":
				return clear(state);
			case "status":
				return event.status === "idle" || event.status === "held" ? clear(state) : false;
			case "entry":
				if (event.entry.owner !== "kernel") return false;
				if (event.entry.kind === "run.end" && event.run === before.item) return clear(state);
				return event.entry.kind === "run.start" && event.run !== before.item ? clear(state) : false;
			case "retry": {
				const own = forRun(before, event.item);
				state.view = { ...own, retries: (own.retries ?? 0) + 1, retry: event };
				return true;
			}
			case "fallback": {
				const { retry: _retry, ...own } = forRun(before, event.item);
				state.view = { ...own, fallback: event };
				return true;
			}
			case "text":
			case "reasoning": {
				const own = forRun(before, event.item);
				if (
					own.attempt?.step === event.step &&
					own.attempt.attempt === event.attempt &&
					own.retry === undefined
				)
					return false;
				const { retry: _retry, ...kept } = own;
				state.view = { ...kept, attempt: { step: event.step, attempt: event.attempt } };
				return true;
			}
			case "step": {
				if (event.item !== before.item || before.retry === undefined) return false;
				const { retry: _retry, ...kept } = before;
				state.view = kept;
				return true;
			}
			case "inbox":
			case "call":
			case "call-output":
			case "wait":
			case "wait-closed":
			case "child":
			case "boundary":
			case "continued":
			case "round":
			case "steered":
			case "tool-start":
			case "tool-end":
				return false;
		}
	},
	save: () => null,
	load: () => undefined,
};

/** The existing watch's read function; no derived scan or mutation. */
export function activityView(state: ActivityState): ActivityView {
	return state.view;
}

function forRun(before: ActivityView, item: string): ActivityView {
	return before.item === item ? before : { item };
}

function clear(state: ActivityState): boolean {
	if (state.view.item === undefined) return false;
	state.view = {};
	return true;
}
