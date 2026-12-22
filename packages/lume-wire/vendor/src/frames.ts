import { type Failure, failureSchema, type Json } from "@repo/data";
import type {
	HostDataOp,
	ClientOp as SessionClientOp,
	SessionOp,
	SettingsIssue,
	SettingsSupplier,
	SubmissionOp,
} from "@repo/session-model";
import { wireContracts } from "./contracts/catalog";
import type {
	ClientRequest,
	OperationName,
	OperationRequest,
	OperationResponse,
	OperationValue,
	RequestId,
	SessionRequest,
	SubmissionRequest,
	WireOperations,
} from "./contracts/operations";

export { type Answer, protocolVersion } from "./contracts/operations";

/** A frame's identity is assigned by its connection, not its method's caller. */
type Frame<N extends OperationName> = N extends OperationName
	? Omit<OperationRequest<N>, "id">
	: never;
type Arguments<N extends OperationName> =
	OperationRequest<N> extends { readonly args: infer A } ? A : never;
export type SessionFrame = {
	[M in SessionOp]: SessionRequest<M, Arguments<`session.${M}`>>;
}[SessionOp];
export type SubmissionFrame = { [M in SubmissionOp]: SubmissionRequest<M> }[SubmissionOp];
/** The client operations served by this version, each named in the scope table. */
export type ClientOp = SessionClientOp | Extract<OperationName, HostDataOp>;
export type ClientFrame = { [M in ClientOp]: ClientRequest<M, Arguments<M>> }[ClientOp];
export type HelloFrame = Frame<"hello">;
export type CancelFrame = Frame<"cancel">;
export type Request = { readonly id: RequestId } & (
	| HelloFrame
	| CancelFrame
	| SessionFrame
	| SubmissionFrame
	| ClientFrame
);
export type ClientValue<Op extends ClientOp> = OperationValue<Op>;
export type SessionValue<M extends SessionOp> = OperationValue<`session.${M}`>;
export type SubmissionValue<M extends SubmissionOp> = OperationValue<`submission.${M}`>;

// Projected, never separately authored: both ends share the operation's answer kind.
function answers<const Names extends readonly OperationName[]>(names: Names) {
	return Object.freeze(
		Object.fromEntries(
			names.map((name) => [
				name.replace(/^(session|submission)\./, ""),
				wireContracts[name].answer,
			]),
		),
	) as {
		readonly [N in Names[number] as N extends `session.${infer M}` | `submission.${infer M}`
			? M
			: N]: WireOperations[N]["answer"];
	};
}
export const sessionAnswers = answers(
	Object.keys(wireContracts).filter((name): name is `session.${SessionOp}` =>
		name.startsWith("session."),
	),
);
export const submissionAnswers = answers(
	Object.keys(wireContracts).filter((name): name is `submission.${SubmissionOp}` =>
		name.startsWith("submission."),
	),
);
export const clientAnswers = answers(
	Object.keys(wireContracts).filter(
		(name): name is ClientOp =>
			name !== "hello" &&
			name !== "cancel" &&
			!name.startsWith("session.") &&
			!name.startsWith("submission."),
	),
);

export type ErrorCode =
	| "unauthorized"
	| "version"
	| "not-found"
	| "invalid"
	| "unavailable"
	| "refused"
	| "deleted"
	| "lagged"
	| "held"
	| "too-large";

/** Optional machine-readable context, additive to the stable code and message. */
export interface ErrorDetail {
	readonly reason: string;
	readonly path: string;
}

/**
 * What an `error` frame carries. `invalid` is a malformed request, `refused` an input the
 * Session's harness did not accept, `deleted` a Session that was deleted, which is never made
 * again, `lagged` a reader that fell behind, `held` a request the Session accepted whose run is held (it continues once `recover` resumes the run), and `too-large` an answer that does not fit in one
 * frame. A run that ended with a failure is `run`, with the item whose
 * run it was and the `Failure` itself, an abort included (kind `aborted`).
 */
export type ErrorBody =
	| {
			readonly code: ErrorCode;
			readonly message: string;
			readonly detail?: ErrorDetail;
			readonly issues?: readonly SettingsIssue[];
			readonly source?: SettingsSupplier;
	  }
	| {
			readonly code: "run";
			readonly message: string;
			readonly item: string;
			readonly failure: Failure;
	  };

/**
 * A frame the server sends, naming the request it answers. A value is the method's result as JSON
 * (see `Answer`); a stream answers with `event`, `change` or `output` frames, then `end` (or, for
 * an action, its result as `value`). An error ends the request, a stream included.
 */
export type Response =
	| { readonly id: RequestId; readonly value: Json }
	| Exclude<OperationResponse<OperationName>, { readonly value: unknown }>;

/** The bounded answer to a request whose value cannot be sent in one frame. */
export function tooLarge(id: number, maxFrameBytes: number): Response {
	const message = `The answer does not fit in one frame of ${maxFrameBytes} bytes.`;
	return { id, error: { code: "too-large", message } };
}

/** A request the server answered with an error, as the caller receives it. */
export class RemoteError extends Error {
	readonly code: ErrorCode;
	readonly detail?: ErrorDetail;

	readonly issues?: readonly SettingsIssue[];
	readonly source?: SettingsSupplier;

	constructor(
		code: ErrorCode,
		message: string,
		detail?: ErrorDetail,
		settings?: {
			readonly issues?: readonly SettingsIssue[];
			readonly source?: SettingsSupplier;
		},
	) {
		super(message);
		this.name = "RemoteError";
		this.code = code;
		if (detail !== undefined) this.detail = detail;
		if (settings?.issues !== undefined) this.issues = settings.issues;
		if (settings?.source !== undefined) this.source = settings.source;
	}
}

/**
 * A run that ended with a failure, as a remote caller receives it: the item whose run it was and
 * the `Failure`, in the shape of the kernel's `RunError`, which this package cannot load.
 */
export class RunError extends Error {
	readonly item: string;
	readonly failure: Failure;

	constructor(item: string, failure: Failure) {
		super(failure.message);
		this.name = "RunError";
		this.item = item;
		this.failure = failure;
	}
}

/**
 * The item and failure of a run's failure, whether read from a thrown `RunError` (the server) or
 * an `error` frame (the client); `undefined` for anything that is not one.
 */
export function runFailureOf(
	candidate: unknown,
): { readonly item: string; readonly failure: Failure } | undefined {
	if (typeof candidate !== "object" || candidate === null) return undefined;
	const { item, failure } = candidate as { readonly item?: unknown; readonly failure?: unknown };
	if (typeof item !== "string") return undefined;
	const checked = failureSchema["~standard"].validate(failure);
	if (checked instanceof Promise || checked.issues) return undefined;
	return { item, failure: checked.value };
}
