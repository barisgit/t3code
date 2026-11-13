import {
	type FiniteOperationName,
	inputSequenceDetails,
	type OperationResult,
	type ProtocolError,
	type ProtocolErrorCode,
	type ProtocolResponse,
	type ProtocolValue,
} from "@repo/protocol";
import type { HeldOutcome } from "./held-sends";

/** An error outcome; it satisfies every operation because it carries no result. */
export interface FakeFailure {
	readonly error: ProtocolError;
}

/** What one finite request settles to, before the response gains the request's ID. */
export type FakeOutcome<TResult> = { readonly result: TResult } | FakeFailure;

/**
 * What a fake operation handler returns: its outcome now, once one awaited value arrives, or
 * through a response promise the fake resolves later.
 */
export type FakeAnswer<TResult> = FakeOutcome<TResult> | Pending<TResult> | Adopted<TResult>;

/**
 * An outcome the fake reaches once one value arrives. `FakeApp.request` awaits `wait` itself, so
 * the response settles in the turn after the value arrives, as an App awaiting it in its own
 * handler would answer. A handler awaiting it first would delay the response by one more turn.
 */
export class Pending<TResult> {
	readonly wait: unknown;
	readonly settle: (value: unknown) => FakeOutcome<TResult>;

	private constructor(wait: unknown, settle: (value: unknown) => FakeOutcome<TResult>) {
		this.wait = wait;
		this.settle = settle;
	}

	static of<TValue, TResult>(
		wait: TValue | PromiseLike<TValue>,
		settle: (value: TValue) => FakeOutcome<TResult>,
	): Pending<TResult> {
		// Sound: `settle` only ever receives the awaited `wait`, which is a TValue.
		return new Pending(wait, settle as (value: unknown) => FakeOutcome<TResult>);
	}
}

/**
 * An outcome the fake reaches by resolving the response promise itself. `FakeApp.request` returns
 * that promise without awaiting it, so the client adopts it as it would a promise an App handler
 * returns. Awaiting it instead would answer one microtask earlier when the test settles it in the
 * request's own turn.
 */
export class Adopted<TResult> {
	readonly start: <TResponse>(
		respond: (outcome: FakeOutcome<TResult>) => TResponse,
	) => Promise<TResponse>;

	constructor(
		start: <TResponse>(respond: (outcome: FakeOutcome<TResult>) => TResponse) => Promise<TResponse>,
	) {
		this.start = start;
	}
}

/** An error outcome carrying only `code` and `message`, as the App's wire errors do. */
export function failure(
	code: ProtocolErrorCode,
	message: string,
	details?: ProtocolValue,
): FakeFailure {
	return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

/** The failure of a send that left the queue undelivered from `sequence` in the submission order. */
export function notDelivered(sequence: number): FakeFailure {
	return failure(
		"not_delivered",
		"session input was discarded before durable append",
		inputSequenceDetails(sequence),
	);
}

/** The answer to a held send: its `result` once appended, else the failure that discarded it. */
export function heldAnswer<TResult>(outcome: HeldOutcome, result: TResult): FakeOutcome<TResult> {
	if ("delivered" in outcome) return { result };
	if (outcome.failed === undefined) return notDelivered(outcome.sequence);
	const { code, message } = outcome.failed;
	return failure(code, message, inputSequenceDetails(outcome.sequence));
}

/** Gives an operation's outcome the request's ID, correlating it with the request's operation. */
export function response<TOperation extends FiniteOperationName, TId extends string>(
	id: TId,
	outcome: FakeOutcome<OperationResult<TOperation>>,
): ProtocolResponse<TOperation, TId> {
	return "error" in outcome ? { id, error: outcome.error } : { id, result: outcome.result };
}
