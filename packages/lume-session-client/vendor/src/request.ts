import {
	LaggedError,
	type OperationFailure,
	RunHeld,
	type UnreadLimits,
} from "@repo/session-model";
import { RemoteError, type Request, type Response, RunError, runFailureOf } from "@repo/wire";

/** What one request's reader holds unread: Session events, action output, operation outcomes. */
export const UNREAD: UnreadLimits = { items: 256, bytes: 16 * 1024 * 1024 };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A request as a caller writes it; the link numbers it. */
export type Outgoing = DistributiveOmit<Request, "id">;

/** Why the client cannot go on: the connection failed, refused the token, or speaks another version. */
export class ConnectError extends Error {
	readonly reason: "unreachable" | "unauthorized" | "version";

	constructor(reason: ConnectError["reason"], message: string) {
		super(message);
		this.name = "ConnectError";
		this.reason = reason;
	}
}

export interface Pending {
	frame(response: Response): void;
	/** The connection ended: `undefined` when this client closed it. */
	closed(error: ConnectError | undefined): void;
}

/** A settled outcome as data, so a result nobody awaits is never an unobserved rejection. */
export type Outcome = { readonly value: unknown } | { readonly error: Error };

/** The value, typed by the caller from the wire's value types (`SessionValue`, `ClientValue`). */
export function unwrap(outcome: Outcome): unknown {
	if ("error" in outcome) throw outcome.error;
	return outcome.value;
}

/** The one place an `error` frame becomes the error a caller sees: a run's failure is a `RunError`. */
export function errorOf(
	response: Response,
): RemoteError | RunError | LaggedError | RunHeld | undefined {
	if (!("error" in response)) return undefined;
	const { error } = response;
	if (error.code === "run") {
		const run = runFailureOf(error);
		return run ? new RunError(run.item, run.failure) : new RemoteError("invalid", error.message);
	}
	if (error.code === "lagged") return new LaggedError(error.message);
	if (error.code === "held") return new RunHeld(error.message);
	return new RemoteError(error.code, error.message, error.detail, error);
}

export function unavailable(message: string): { readonly failed: OperationFailure } {
	return { failed: { reason: "unavailable", message } };
}

/** What a stream needs of its link: numbering and sending a request, forgetting it, cancelling it. */
export interface Requests {
	/** Sends `frame` as a request answered through `pending`; the connection's error if it ended. */
	open(frame: Outgoing, pending: Pending): number | ConnectError;
	/** Stops waiting for request `id`; whether it was still pending. */
	drop(id: number): boolean;
	/** Asks the server to stop the stream of request `id`. */
	cancel(id: number): void;
}
