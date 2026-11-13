import {
	addTurnTotals,
	EMPTY_TURN_TOTALS,
	type ObservedSessionEvent,
	type ProtocolUsage,
	type SessionEventEnvelope,
} from "@repo/protocol";

/**
 * The `error.code` vocabulary of a request's result record, version 1. A forever contract: new
 * codes are additive.
 */
export type RequestErrorCode =
	| "trust_required"
	| "model_required"
	| "credentials_required"
	| "session_not_found"
	| "workspace_mismatch"
	| "session_active"
	| "session_conflict"
	| "host_refused"
	| "no_session"
	| "settings_invalid"
	| "input_unreadable"
	| "dispatch_failed"
	| "turn_failed"
	| "turn_aborted"
	| "empty_answer"
	| "wait_limit"
	| "internal";

type TurnEnd = Extract<ObservedSessionEvent, { readonly type: "turn_end" }>;

/**
 * The closing record of one request run by a headless client: what its own turns produced. A
 * consumer reads it as one JSON line; the field order is part of the contract. Usage and cost are
 * summed over the request's turns and null without one.
 */
export interface RequestResultRecord {
	readonly type: "result";
	readonly version: 1;
	readonly ok: boolean;
	readonly exitCode: number;
	readonly sessionId: string | null;
	/** The last turn's text; null when there is none or it is empty. */
	readonly answer: string | null;
	readonly stopCause: TurnEnd["stopCause"] | null;
	readonly turns: number;
	/** A field is null only when no turn reported it. */
	readonly usage: ProtocolUsage | null;
	readonly costUsd: number | null;
	/**
	 * True only when `costUsd` is the complete total, false for a known subtotal, null when a turn
	 * of an older producer left it unknown.
	 */
	readonly costComplete: boolean | null;
	readonly error: { readonly code: RequestErrorCode; readonly message: string } | null;
}

/** One Session event of the request, as observed, wrapped for a record stream. */
export interface RequestEventRecord {
	readonly type: "event";
	readonly version: 1;
	readonly event: SessionEventEnvelope;
}

/** What {@link requestResultRecord} needs beyond the request's turns. */
export interface RequestOutcome {
	/** The Session the request opened; undefined when it never attached. */
	readonly sessionId: string | undefined;
	/** The caller's exit policy: `ok` is true exactly when this is 0. */
	readonly exitCode: number;
	readonly error: RequestResultRecord["error"];
}

/** The event record of `envelope`. */
export function requestEventRecord(envelope: SessionEventEnvelope): RequestEventRecord {
	return { type: "event", version: 1, event: envelope };
}

/** The result record of a request whose own turns ended with `turnEnds`, in observation order. */
export function requestResultRecord(
	turnEnds: readonly TurnEnd[],
	outcome: RequestOutcome,
): RequestResultRecord {
	const last = turnEnds.at(-1);
	return {
		type: "result",
		version: 1,
		ok: outcome.exitCode === 0,
		exitCode: outcome.exitCode,
		sessionId: outcome.sessionId ?? null,
		answer: last === undefined || last.finalText.length === 0 ? null : last.finalText,
		stopCause: last?.stopCause ?? null,
		turns: turnEnds.length,
		...totals(turnEnds),
		error: outcome.error,
	};
}

/**
 * Usage and cost summed over `turns`, all null without one. Cost is complete only when every
 * turn's was; an unknown one leaves it unknown unless another turn already makes it a known
 * subtotal.
 */
function totals(
	turns: readonly TurnEnd[],
): Pick<RequestResultRecord, "usage" | "costUsd" | "costComplete"> {
	if (turns.length === 0) return { usage: null, costUsd: null, costComplete: null };

	const { usage, costUsd } = turns.reduce(
		(sum, turn) =>
			addTurnTotals(sum, { usage: turn.usage, costUsd: turn.costUsd, costComplete: true }),
		EMPTY_TURN_TOTALS,
	);
	return { usage, costUsd, costComplete: costComplete(turns.map((turn) => turn.costComplete)) };
}

function costComplete(turns: readonly (boolean | undefined)[]): boolean | null {
	if (turns.includes(false)) return false;
	return turns.includes(undefined) ? null : true;
}
