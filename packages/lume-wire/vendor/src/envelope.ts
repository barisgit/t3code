import type { Json, SchemaIssue } from "@repo/data";
import { invalidRequest, safeIntake } from "./contracts/catalog";
import {
	type CancelFrame,
	clientAnswers,
	type HelloFrame,
	type Request,
	type Response,
	type SessionFrame,
	type SubmissionFrame,
	sessionAnswers,
	submissionAnswers,
} from "./frames";

// The envelope checks at each end: a decoded line becomes a typed frame only when its op, method
// and identifying fields are recognised. Named contracts then validate the actual request.
// Harness-specific inputs and wait completions remain their backend owners' schemas.

type Fields = { readonly [key: string]: unknown };

function fieldsOf(value: unknown): Fields | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Fields)
		: undefined;
}

function isRequestId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A request, or why a frame is not one (with its id when it had a usable one). */
export type ParsedRequest =
	| { readonly request: Request }
	| {
			readonly id?: number;
			readonly invalid: string;
			readonly detail?: SchemaIssue["detail"];
			readonly close?: boolean;
	  };

type Check = (frame: Fields & { readonly id: number }) => ParsedRequest;

const hello: Check = (frame) => {
	const invalid = invalidRequest(frame as Request);
	return invalid === undefined
		? { request: frame as Request & HelloFrame }
		: { id: frame.id, invalid: invalid.message, detail: invalid.detail };
};

const cancel: Check = (frame) =>
	isRequestId(frame.stream)
		? { request: frame as Request & CancelFrame }
		: { id: frame.id, invalid: "A cancel names the stream request id." };

const session: Check = (frame) => {
	if (typeof frame.session !== "string" || !Array.isArray(frame.args))
		return { id: frame.id, invalid: "A Session frame names a Session and carries its arguments." };
	if (typeof frame.method !== "string" || !Object.hasOwn(sessionAnswers, frame.method))
		return {
			id: frame.id,
			invalid: `No Session method ${typeof frame.method === "string" ? frame.method.slice(0, 128) : "of that type"}.`,
		};
	return { request: frame as Request & SessionFrame };
};

const submission: Check = (frame) => {
	if (typeof frame.session !== "string" || typeof frame.key !== "string")
		return { id: frame.id, invalid: "A submission frame names a Session and a key." };
	if (typeof frame.method !== "string" || !Object.hasOwn(submissionAnswers, frame.method))
		return {
			id: frame.id,
			invalid: `No submission method ${typeof frame.method === "string" ? frame.method.slice(0, 128) : "of that type"}.`,
		};
	return { request: frame as Request & SubmissionFrame };
};

/** The operations whose arguments are always secret, served on a protected connection only. */
export const secretOperations: ReadonlySet<string> = new Set([
	"accounts.answer",
	"extension.signInAnswer",
	"sessions.environment",
]);

const client: Check = (frame) => {
	if (typeof frame.op !== "string" || !Object.hasOwn(clientAnswers, frame.op))
		return {
			id: frame.id,
			invalid: `No operation ${typeof frame.op === "string" ? frame.op.slice(0, 128) : "of that type"}.`,
		};
	// The dispatch checks protection before validating any part of a secret request.
	if (!secretOperations.has(frame.op) && !Array.isArray(frame.args)) {
		const issue = safeIntake(frame.op, {
			message: "",
			detail: { reason: "type", path: "#/args" },
		});
		return {
			id: frame.id,
			invalid: issue?.message ?? `${frame.op} carries its arguments.`,
			detail: issue?.detail,
		};
	}
	return { request: frame as Request };
};

const checks: { readonly [op: string]: Check } = {
	hello,
	cancel,
	session,
	submission,
};

/** Full boundary validation, including positional arguments and option fields. */
export function parseRequest(value: unknown): ParsedRequest {
	const parsed = parseEnvelope(value);
	if ("invalid" in parsed || parsed.request.op === "hello") return parsed;
	const invalid = invalidRequest(parsed.request);
	return invalid === undefined
		? parsed
		: { id: parsed.request.id, invalid: invalid.message, detail: invalid.detail };
}

/** Routes ordinary requests without reading arguments; hello is checked before authentication. */
export function parseEnvelope(value: unknown): ParsedRequest {
	const frame = fieldsOf(value);
	if (frame === undefined || !isRequestId(frame.id))
		return { invalid: "A frame needs an id.", close: frame?.op === "hello" };
	// Own names only: an inherited one such as `toString` is an unknown operation.
	const check =
		typeof frame.op === "string" && Object.hasOwn(checks, frame.op) ? checks[frame.op] : undefined;
	const parsed = (check ?? client)(frame as Fields & { readonly id: number });
	return "invalid" in parsed && frame.op === "hello" ? { ...parsed, close: true } : parsed;
}

/** A response, or `undefined` for a frame that is not one. */
export function parseResponse(value: unknown): Response | undefined {
	const frame = fieldsOf(value);
	if (frame === undefined || !isRequestId(frame.id)) return undefined;
	const { id } = frame;
	if ("value" in frame) return { id, value: frame.value as Json };
	if ([frame.event, frame.change, frame.snapshot].some((item) => fieldsOf(item) !== undefined))
		return frame as Response;
	if (typeof frame.output === "string") return { id, output: frame.output };
	if (frame.lagged === true) return { id, lagged: true };
	if (fieldsOf(frame.outcome) !== undefined) return frame as Response;
	if (frame.opened === true) return { id, opened: true };
	if (frame.end === true) return { id, end: true };
	const error = fieldsOf(frame.error);
	if (error && typeof error.code === "string" && typeof error.message === "string")
		return frame as Response;
	return undefined;
}
