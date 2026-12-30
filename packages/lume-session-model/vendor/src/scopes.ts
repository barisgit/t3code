import type { Json } from "@repo/data";
import type { Session, Submission } from "./session";

/** Every grant the local owner holds. Tokens hold only the grants named for them. */
export const allScopes = Object.freeze([
	"sessions.read",
	"sessions.send",
	"sessions.start",
	"sessions.manage",
	"sessions.recover",
	"sessions.environment",
	"waits.complete",
	"actions.run",
	"host.read",
	"settings.write",
	"clients.write",
	"accounts.manage",
	"accounts.spend",
	"credentials.manage",
] as const);

/** What a principal or an in-process client may do. */
export type Scope = (typeof allScopes)[number];

type Methods<T> = {
	[K in keyof T]: T[K] extends (...args: never[]) => unknown ? K : never;
}[keyof T];
/** Every method of `Session`, and of `Submission`: the wire gives each a frame. */
export type SessionOp = Methods<Session<Json, Json>>;
export type SubmissionOp = Methods<Submission<Json>>;
/** Every client operation beside one Session's methods. */
export type ClientOp =
	| "sessions.open"
	| "sessions.get"
	| "sessions.list"
	| "sessions.summary"
	| "sessions.info"
	| "sessions.changes"
	| "data.list"
	| "media.read"
	| "waits"
	| "complete"
	| "actions.list"
	| "actions.run"
	| "extensions.describe"
	| "extension.call"
	| "extension.watch"
	| "extension.signInAnswer";

/** Operations of the host data, settings, account and model contracts. */
export type HostDataOp =
	| "host.list"
	| "host.watch"
	| "settings.view"
	| "settings.set"
	| "settings.reset"
	| "settings.repair"
	| "models.favorite"
	| "roles.catalogue"
	| "clientSettings.write"
	| "accounts.history"
	| "accounts.signIn"
	| "accounts.answer"
	| "accounts.cancel"
	| "accounts.signOut"
	| "accounts.remove"
	| "accounts.refresh"
	| "accounts.useResetCredit"
	| "sessions.select"
	| "sessions.rename"
	| "sessions.environment"
	| "extensions.reload";

/**
 * The scope each operation needs, one entry per operation, so a new method cannot go unchecked.
 * The server checks a frame against it and the host checks an in-process client's call.
 */
export interface OperationScopes {
	readonly session: { readonly [M in SessionOp]: Scope };
	readonly submission: { readonly [M in SubmissionOp]: Scope };
	readonly client: { readonly [Op in ClientOp]: Scope };
	readonly host: { readonly [Op in HostDataOp]: Scope };
}
const read = "sessions.read";
const send = "sessions.send";
const manage = "sessions.manage";

/** The scope table every server and in-process client checks a call against. */
export const operationScopes: OperationScopes = Object.freeze({
	session: Object.freeze({
		info: read,
		send,
		submission: read,
		inbox: read,
		waits: read,
		complete: "waits.complete",
		children: read,
		history: read,
		events: read,
		watch: read,
		page: read,
		running: read,
		calls: read,
		resolve: manage,
		cancelCall: manage,
		stop: manage,
		recover: "sessions.recover",
		compact: manage,
		fork: manage,
		abort: send,
		close: read,
	}),
	submission: Object.freeze({
		accepted: read,
		result: read,
		events: read,
		withdraw: send,
		abort: send,
	}),
	client: Object.freeze({
		"sessions.open": "sessions.start",
		"sessions.get": read,
		"sessions.list": read,
		"sessions.summary": read,
		"sessions.info": read,
		"sessions.changes": read,
		// Declared data names no Session, so reading it needs only the read scope, as roles do.
		"data.list": read,
		"media.read": read,
		waits: read,
		complete: "waits.complete",
		"actions.list": read,
		"actions.run": "actions.run",
		"extensions.describe": read,
		"extension.call": "actions.run",
		"extension.watch": read,
		"extension.signInAnswer": "credentials.manage",
	}),
	host: Object.freeze({
		"host.list": "host.read",
		"host.watch": "host.read",
		"roles.catalogue": "host.read",
		"settings.view": read,
		"settings.set": "settings.write",
		"settings.reset": "settings.write",
		"settings.repair": "settings.write",
		"models.favorite": "settings.write",
		"clientSettings.write": "clients.write",
		"accounts.history": "host.read",
		"accounts.signIn": "accounts.manage",
		"accounts.answer": "accounts.manage",
		"accounts.cancel": "accounts.manage",
		"accounts.signOut": "accounts.manage",
		"accounts.remove": "accounts.manage",
		"accounts.refresh": "accounts.manage",
		"accounts.useResetCredit": "accounts.spend",
		"sessions.select": send,
		"sessions.rename": manage,
		// It decides what every command of the Session runs, so it is no part of managing one.
		"sessions.environment": "sessions.environment",
		// A reload runs the extension code and settings already on disk: the owner's settings
		// authority, not a new one.
		"extensions.reload": "settings.write",
	}),
});

/**
 * The scope a Session `close` with `options` needs: a `stop` stops work as `abort` does, so it
 * needs `abort`'s; any other close, `close`'s. `options` may be unchecked input.
 */
export function closeScope(options: unknown): Scope {
	const stop =
		typeof options === "object" && options !== null && (options as { stop?: unknown }).stop;
	return stop === true ? operationScopes.session.abort : operationScopes.session.close;
}
