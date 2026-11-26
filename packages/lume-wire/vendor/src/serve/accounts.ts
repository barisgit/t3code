import { isJsonValue } from "@repo/data";
import {
	ACCOUNT_HISTORY_PAGE_LIMIT,
	ACCOUNTS_UNAVAILABLE,
	AccountRefused,
	type AccountsClient,
} from "@repo/session-model";
import { type ErrorCode, RemoteError, type Response } from "../frames";
import { relayed, untilAborted } from "./abort";
import type { Caller, Frame } from "./dispatch";
import { deletedBy } from "./reach";

/**
 * A backend's account client, as `host.connect()` serves it. One backend client serves every
 * connection, so the wire still owns which connection can use a flow id.
 */
export type AccountsBackend = AccountsClient["accounts"];

/** Only wire-owned errors and explicitly public backend refusals may cross with a message. */
class AccountWireError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
	}
}

async function requireReach(at: Caller, session: string | undefined): Promise<void> {
	if (session === undefined) return;
	const reached = await at.reach(session).catch((error: unknown) => {
		if (deletedBy(error)) return false;
		throw error;
	});
	if (!reached) throw new AccountWireError("unauthorized", "That Session is not reachable.");
}

function accountsOf({ backend }: Caller): AccountsBackend {
	if (backend.accounts === undefined)
		throw new AccountWireError("unavailable", ACCOUNTS_UNAVAILABLE);
	return backend.accounts;
}

function flowOf({ accountFlows }: Caller, flowId: string): AbortController {
	const flow = accountFlows.get(flowId);
	if (flow === undefined)
		throw new AccountWireError("not-found", "No such sign-in on this connection.");
	return flow;
}

async function* signIn(
	{ id, args: [input] }: Frame<"accounts.signIn">,
	at: Caller,
): AsyncGenerator<Response> {
	await requireReach(at, input.session);
	const accounts = accountsOf(at);
	// Also cancel if serving stops early (e.g. an oversized answer), without closing the connection.
	const flow = new AbortController();
	const signal = AbortSignal.any([at.signal, at.ended, flow.signal]);
	let flowId: string | undefined;
	let completed = false;
	const forget = () => {
		if (flowId !== undefined && at.accountFlows.get(flowId) === flow)
			at.accountFlows.delete(flowId);
	};
	signal.addEventListener("abort", forget, { once: true });
	try {
		if (signal.aborted) return yield { id, end: true };
		for await (const change of relayed(accounts.signIn({ ...input, signal }), signal)) {
			if (signal.aborted) break;
			if (flowId === undefined) {
				if (at.accountFlows.has(change.flowId))
					throw new AccountWireError("unavailable", "A sign-in flow id is already in use.");
				flowId = change.flowId;
				at.accountFlows.set(flowId, flow);
			} else if (change.flowId !== flowId) {
				throw new AccountWireError("unavailable", "A sign-in flow id changed during the stream.");
			}
			completed = change.step.kind === "done" || change.step.kind === "failed";
			if (completed) forget();
			yield { id, change };
			if (completed) break;
		}
	} finally {
		forget();
		signal.removeEventListener("abort", forget);
		if (!completed && !signal.aborted) flow.abort();
	}
	yield { id, end: true };
}

/** A void account operation acknowledges only completion, never a backend payload. */
async function acknowledged(
	id: number,
	{ signal }: Caller,
	pending: Promise<null>,
): Promise<Response> {
	await untilAborted(pending, signal);
	return { id, value: null };
}

export const accountFrames = {
	"accounts.signIn": signIn,
	async *"accounts.answer"({ id, args: [input] }: Frame<"accounts.answer">, at: Caller) {
		const accounts = accountsOf(at);
		flowOf(at, input.flowId);
		yield await acknowledged(id, at, accounts.answer(input));
	},
	async *"accounts.cancel"({ id, args: [input] }: Frame<"accounts.cancel">, at: Caller) {
		accountsOf(at);
		flowOf(at, input.flowId).abort();
		yield { id, value: null };
	},
	async *"accounts.signOut"({ id, args: [input] }: Frame<"accounts.signOut">, at: Caller) {
		yield await acknowledged(id, at, accountsOf(at).signOut(input));
	},
	async *"accounts.remove"({ id, args: [input] }: Frame<"accounts.remove">, at: Caller) {
		yield await acknowledged(id, at, accountsOf(at).remove(input));
	},
	async *"accounts.refresh"({ id, args: [input] }: Frame<"accounts.refresh">, at: Caller) {
		yield await acknowledged(id, at, accountsOf(at).refresh(input));
	},
	async *"accounts.useResetCredit"(
		{ id, args: [input] }: Frame<"accounts.useResetCredit">,
		at: Caller,
	) {
		const value = await untilAborted(accountsOf(at).useResetCredit(input), at.signal);
		if (!isJsonValue(value)) throw new AccountWireError("unavailable", "Invalid account result.");
		yield { id, value };
	},
	async *"accounts.history"({ id, args: [input] }: Frame<"accounts.history">, at: Caller) {
		await requireReach(at, input.session);
		const limit = Math.min(input.limit ?? ACCOUNT_HISTORY_PAGE_LIMIT, ACCOUNT_HISTORY_PAGE_LIMIT);
		const value = await untilAborted(accountsOf(at).history({ ...input, limit }), at.signal);
		if (!isJsonValue(value)) throw new AccountWireError("unavailable", "Invalid account result.");
		yield { id, value };
	},
};

/** Arbitrary backend exceptions can contain credentials; only trusted messages cross. */
export function accountRefusal(id: number, error: unknown): Response {
	if (error instanceof AccountRefused || error instanceof AccountWireError)
		return { id, error: { code: error.code, message: error.message } };
	const code = error instanceof RemoteError ? error.code : "unavailable";
	return { id, error: { code, message: "Unable to serve the account request." } };
}
