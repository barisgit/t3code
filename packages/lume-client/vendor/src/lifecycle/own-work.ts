import type { ObservedSessionEvent } from "@repo/protocol";
import type { SessionIdleSettlement } from "./contracts";

type TurnEnd = Extract<ObservedSessionEvent, { type: "turn_end" }>;

/**
 * Follows what one sent input causes on a Session other clients also use, from the Session's
 * events alone. The work is the turn that delivered the input (named by its `inputId`), the
 * background calls started in its turns, and the report turns those calls wake.
 *
 * Feed every event of the attachment in order through {@link observe}; it answers whether the
 * event belongs to the work. The work is settled once its input was delivered and each of its
 * turns is done with no live call or report of its own left, or when the Session goes idle after
 * the delivery. Turns and calls of other clients never keep it unsettled. Services are the work's,
 * but a service never keeps it waiting.
 */
export class OwnWork {
	readonly #inputId: string;
	/** Own turns by id: true once the turn is done. */
	readonly #turns = new Map<string, boolean>();
	/** Own calls by id with whether each is a service; ended calls are removed. */
	readonly #calls = new Map<string, boolean>();
	/** Every call that was ever own, so its later events stay own. */
	readonly #everCalls = new Set<string>();
	/** Entry ids of own calls' ends whose report turn has not started. */
	readonly #awaitedWakes = new Set<string>();
	/** The turn between its `running` and `done`, and so the owner of its events. */
	#current: string | undefined;
	#delivered = false;
	#idle = false;
	#eventCount = 0;
	#turnEnd: TurnEnd | undefined;
	#failureDetail: string | undefined;

	constructor(inputId: string) {
		this.#inputId = inputId;
	}

	/** Whether the input reached a turn. */
	get delivered(): boolean {
		return this.#delivered;
	}

	/** Own turns that are not done. */
	get openTurnIds(): readonly string[] {
		return [...this.#turns].filter(([, done]) => !done).map(([turnId]) => turnId);
	}

	/** Own calls that have not ended, services included. */
	get liveCallIds(): readonly string[] {
		return [...this.#calls.keys()];
	}

	get settled(): boolean {
		if (!this.#delivered) return false;
		if (this.#idle) return true;
		if (this.openTurnIds.length > 0 || this.#awaitedWakes.size > 0) return false;
		return ![...this.#calls.values()].some((service) => !service);
	}

	/** What the work observed: its event count, its last turn's end and failure reason. */
	settlement(): SessionIdleSettlement {
		return {
			eventCount: this.#eventCount,
			...(this.#turnEnd === undefined ? {} : { turnEnd: this.#turnEnd }),
			...(this.#failureDetail === undefined ? {} : { failureDetail: this.#failureDetail }),
		};
	}

	/** Applies one event in order and answers whether it belongs to this work. */
	observe(event: ObservedSessionEvent): boolean {
		const own = this.#attribute(event);
		if (own) this.#eventCount += 1;
		return own;
	}

	#attribute(event: ObservedSessionEvent): boolean {
		if (event.type === "followup_delivered") {
			if (event.turnId === undefined || !event.inputIds?.includes(this.#inputId)) return false;
			this.#delivered = true;
			this.#turns.set(event.turnId, false);
			return true;
		}
		if (event.type === "turn_lifecycle") return this.#lifecycle(event.lifecycle);
		if (event.type === "idle") {
			this.#idle = this.#delivered;
			return false;
		}
		if (event.type === "call_background") {
			if (this.#current === undefined || !this.#turns.has(this.#current)) return false;
			this.#calls.set(event.callId, event.service);
			this.#everCalls.add(event.callId);
			return true;
		}
		if (event.type === "entries_committed") return this.#entry(event);
		if (event.type === "call_end") {
			this.#calls.delete(event.callId);
			return this.#everCalls.has(event.callId);
		}
		if (event.type === "call_progress") return this.#everCalls.has(event.callId);
		return this.#inOwnTurn(event);
	}

	#lifecycle(lifecycle: Extract<ObservedSessionEvent, { type: "turn_lifecycle" }>["lifecycle"]) {
		if (lifecycle.private === true) return false;
		const { turnId, state } = lifecycle;

		for (const wake of lifecycle.inputs?.wakeEntryIds ?? []) {
			if (this.#awaitedWakes.delete(wake) && !this.#turns.has(turnId)) {
				this.#turns.set(turnId, false);
			}
		}
		const own = this.#turns.has(turnId);

		if (state === "done") {
			if (own) this.#turns.set(turnId, true);
			if (this.#current === turnId) this.#current = undefined;
		} else if (state !== "queued") this.#current = turnId;
		return own;
	}

	/** A call's end commits its wake entry; the report turn consumes it by that entry's id. */
	#entry(event: Extract<ObservedSessionEvent, { type: "entries_committed" }>): boolean {
		const { entry } = event;
		if (entry.kind !== "call_end") return this.#inOwnTurn(event);

		// A call's end belongs to the call's owner, whichever turn runs when it is committed.
		if (!this.#everCalls.has(entry.callId)) return false;
		if (entry.status !== "killed" && this.#calls.get(entry.callId) === false) {
			this.#awaitedWakes.add(entry.id);
		}
		return true;
	}

	/** Everything else is the work's exactly while one of its turns executes. */
	#inOwnTurn(event: ObservedSessionEvent): boolean {
		if (this.#current === undefined || !this.#turns.has(this.#current)) return false;
		if (event.type === "turn_start") this.#failureDetail = undefined;
		else if (event.type === "turn_end") this.#turnEnd = event;
		else if (event.type === "turn_failure_detail") this.#failureDetail = event.detail;
		return true;
	}
}
