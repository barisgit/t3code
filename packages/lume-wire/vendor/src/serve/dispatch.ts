// The server's side of the wire over any `Client`-shaped backend: the scope of every frame from
// `operationScopes`, then the Session it reaches, both before anything is looked up through the
// backend; one case per method of `Session` and `Submission` and one handler per client
// operation, so a method left out does not compile. A host is the backend in the server; tests
// supply a fake.
import {
	checkedEnvironment,
	checkedSessionQuery,
	checkedSessionSummary,
	closeScope,
	LaggedError,
	operationScopes,
	RunHeld,
	type Scope,
	type Session,
	UnknownUnitError,
	UnservedFoldError,
} from "@repo/session-model";
import { fitsFrame } from "../connection";
import { invalidRequest } from "../contracts/catalog";
import {
	type ClientFrame,
	type ErrorCode,
	RemoteError,
	type Request,
	type Response,
	runFailureOf,
	type SessionFrame,
	type SubmissionFrame,
} from "../frames";
import { relayed, untilAborted } from "./abort";
import { accountFrames, accountRefusal } from "./accounts";
import type { Attachments } from "./attachments";
import { fittedPage, fittedSummary } from "./catalog";
import { extensionOps } from "./extensions";
import { listHostData, watchHostData } from "./host-data";
import { mediaFrames } from "./media";
import {
	type Backend,
	deletedBy,
	type Principal,
	type Reader,
	reachable,
	reachablePage,
	reaches,
	reachesRow,
	reachesWait,
	recordFor,
	shownChange,
} from "./reach";
import { json, sessionFrame, submissionFrame, unhandled } from "./session-requests";
import { needsProtection, settingsFrames } from "./settings";

export type { Backend, Principal } from "./reach";

/** A request the dispatch answers: everything but the connection's own `hello` and `cancel`. */
export type Dispatched = Request & (SessionFrame | SubmissionFrame | ClientFrame);

const refused = (id: number, what: string): Response => ({
	id,
	error: { code: "unauthorized", message: `Not permitted: ${what}.` },
});

/**
 * A backend's failure as an `error` frame: a run's failure as itself (the kernel's `RunError`
 * carries its `item` and `failure`), a deleted Session as `deleted`, a `RemoteError` with its
 * code, a host's `NotFoundError` (known by its name, as the wire cannot load the host) as
 * `not-found`, a watch or page of an unserved fold, or a page of a unit its state does not hold,
 * `not-found` naming the argument, anything else `invalid`.
 */
function failed(id: number, error: unknown): Response {
	const message = error instanceof Error ? error.message : String(error);
	const run = runFailureOf(error);
	if (run !== undefined) return { id, error: { code: "run", message, ...run } };
	if (deletedBy(error)) return { id, error: { code: "deleted", message } };
	if (error instanceof LaggedError) return { id, error: { code: "lagged", message } };
	if (error instanceof RunHeld) return { id, error: { code: "held", message } };
	if (error instanceof UnservedFoldError) {
		const path = error.reason === "unserved-fold" ? "#/args/0/fold" : "#/args/0/version";
		return { id, error: { code: "not-found", message, detail: { reason: error.reason, path } } };
	}
	if (error instanceof UnknownUnitError) {
		const detail = { reason: "unknown-unit", path: "#/args/0/before" };
		return { id, error: { code: "not-found", message, detail } };
	}
	if (error instanceof Error && error.name === "NotFoundError")
		return { id, error: { code: "not-found", message } };
	const code: ErrorCode = error instanceof RemoteError ? error.code : "invalid";
	return { id, error: { code, message } };
}

export type Frame<Op extends ClientFrame["op"]> = Request &
	Extract<ClientFrame, { readonly op: Op }>;
export interface Caller extends Reader {
	readonly accountFlows: Map<string, AbortController>;
	readonly attachments: Attachments;
	/** The served connection, the identity that owns the extension sign-ins started over it. */
	readonly connection: object;
	readonly ended: AbortSignal;
	readonly maxFrameBytes: number;
	reach(session: string): Promise<boolean>;
}

/** One handler per client operation; the compiler rejects one left out. */
const clientOps: {
	readonly [Op in ClientFrame["op"]]: (frame: Frame<Op>, at: Caller) => AsyncGenerator<Response>;
} = {
	// An id that names an existing Session is authorized as that Session, whatever parent the
	// frame names; only a new Session is authorized by its parent, which the principal must reach.
	async *"sessions.open"(
		{ id, args: [options] },
		{ backend, principal, reach, signal, attachments },
	) {
		const existing =
			options.id === undefined
				? undefined
				: await recordFor(backend, principal, options.id, signal);
		if (existing === "hidden") return yield refused(id, "open a Session outside your reach");
		const anchor = existing?.id ?? options.parent;
		if (principal.sessions !== "all" && (anchor === undefined || !(await reach(anchor))))
			return yield refused(id, "open a Session outside your reach");
		// A new Session's checkout is where its tools and `files` calls may go, so naming one is for
		// a principal that reaches the host; a confined one's child keeps its parent's.
		if (principal.sessions !== "all" && existing === undefined && options.checkout !== undefined)
			return yield refused(id, "choose a Session's checkout");
		const opening: Promise<Session<never, unknown>> =
			"harness" in options ? backend.sessions.open(options) : backend.sessions.open(options);
		yield { id, value: json(await attachments.attach(id, opening, signal)) };
	},
	// Opened through the backend, so a Session it cannot serve fails here, not at its first method.
	async *"sessions.get"({ id, args: [session] }, { backend, reach, signal, attachments }) {
		if (!(await reach(session))) return yield refused(id, session);
		yield { id, value: json(await attachments.attach(id, backend.sessions.get(session), signal)) };
	},
	// A query that names a Session (`parent`, `root`) is authorized as that Session before the
	// backend sees it, and every Session under a reachable one is reachable, so its page passes
	// through; so does any page for a principal that reaches every Session.
	async *"sessions.list"({ id, args }, at) {
		const query = checkedSessionQuery(args[0]);
		for (const named of [query.parent, query.root])
			if (named !== undefined && !(await at.reach(named))) return yield refused(id, named);
		const anchored = query.parent !== undefined || query.root !== undefined;
		const page =
			anchored || at.principal.sessions === "all"
				? await untilAborted(at.backend.sessions.list(query), at.signal)
				: await reachablePage(query, at);
		yield { id, value: json(fittedPage(id, page, query.order ?? "id", at.maxFrameBytes)) };
	},
	async *"sessions.summary"({ id, args: [given] }, { backend, reach, signal, maxFrameBytes }) {
		const query = checkedSessionSummary(given);
		if (!(await reach(query.within))) return yield refused(id, query.within);
		const summary = await untilAborted(backend.sessions.summary(query), signal);
		yield { id, value: json(fittedSummary(id, summary, maxFrameBytes)) };
	},
	// The backend's answer, `undefined` and `deleted` included, goes only to a principal that may
	// know the id. Any other is answered the record its reach check read, so no second lookup can
	// tell it a deletion; a Session it does not reach is refused.
	async *"sessions.info"({ id, args: [session] }, { backend, principal, signal }) {
		if (typeof session !== "string") throw new RemoteError("invalid", "info names a Session id.");
		const told = principal.sessions === "all" || principal.sessions.includes(session);
		if (told)
			return yield { id, value: json(await untilAborted(backend.sessions.info(session), signal)) };
		const found = await recordFor(backend, principal, session, signal);
		if (found === undefined || found === "hidden") return yield refused(id, session);
		if (!(await reachesRow(backend, principal, found, signal))) return yield refused(id, session);
		yield { id, value: json(found) };
	},
	// Pulled from the backend only as the peer reads, as events are.
	async *"sessions.changes"({ id, args: [options] }, at) {
		const after: unknown = options?.after;
		if (after !== undefined && typeof after !== "string")
			throw new RemoteError("invalid", "A feed's `after` is a cursor it gave.");
		const feed = at.backend.sessions.changes({
			...(after === undefined ? {} : { after }),
			signal: at.signal,
		});
		for await (const change of relayed(feed, at.signal)) {
			const shown = await shownChange(change, at);
			if (shown === undefined) continue;
			// A batch too large for one frame crosses as a reset at its cursor, never in parts that
			// would share it: the reader lists again, in pages, and goes on after it.
			const frame = { id, change: shown };
			yield fitsFrame(frame, at.maxFrameBytes)
				? frame
				: { id, change: { reset: true, cursor: shown.cursor } };
		}
		yield { id, end: true };
	},
	"host.list": listHostData,
	"host.watch": watchHostData,
	async *"roles.catalogue"({ id, args: [query] }, { backend, signal }) {
		if (backend.roles === undefined)
			throw new RemoteError("unavailable", "This backend has no role catalogue.");
		yield { id, value: json(await untilAborted(backend.roles.catalogue(query), signal)) };
	},
	...settingsFrames,
	...mediaFrames,
	...accountFrames,
	async *"sessions.select"(
		{ id, args: [input], attachment },
		{ backend, reach, signal, attachments },
	) {
		if (!(await reach(input.session))) return yield refused(id, input.session);
		attachments.find(input.session, attachment);
		const { select } = backend.sessions;
		if (select === undefined)
			throw new RemoteError("unavailable", "This backend does not select for a Session.");
		await untilAborted(select(input), signal);
		yield { id, value: null };
	},
	async *"sessions.rename"(
		{ id, args: [input], attachment },
		{ backend, reach, signal, attachments },
	) {
		if (!(await reach(input.session))) return yield refused(id, input.session);
		attachments.find(input.session, attachment);
		const { rename } = backend.sessions;
		if (rename === undefined)
			throw new RemoteError("unavailable", "This backend does not rename Sessions.");
		yield { id, value: json(await untilAborted(rename(input), signal)) };
	},
	async *"sessions.environment"(
		{ id, args: [input], attachment },
		{ backend, reach, signal, attachments },
	) {
		if (!(await reach(input.session))) return yield refused(id, input.session);
		attachments.find(input.session, attachment);
		checkedEnvironment(input.variables);
		const { environment } = backend.sessions;
		if (environment === undefined)
			throw new RemoteError("unavailable", "This backend takes no environment.");
		await untilAborted(environment(input), signal);
		yield { id, value: null };
	},
	async *"data.list"({ id, args }, { backend, signal }) {
		const prefix: unknown = args[0]?.prefix;
		if (prefix !== undefined && typeof prefix !== "string")
			throw new RemoteError("invalid", "A data list's `prefix` is a string.");
		yield { id, value: json(await untilAborted(backend.data.list(...args), signal)) };
	},
	async *waits({ id, args }, { backend, reach, signal }) {
		const session = args[0]?.session;
		if (session !== undefined) {
			if (!(await reach(session))) return yield refused(id, session);
			const waits = await untilAborted(backend.waits({ session }), signal);
			const value = await reachable(waits.value, (wait) => reach(wait.session));
			yield { id, value: json({ ...waits, value }) };
			return;
		}
		const waits = await untilAborted(backend.waits(), signal);
		yield { id, value: json(await reachable(waits, (wait) => reach(wait.session))) };
	},
	async *complete({ id, args }, { backend, reach, signal }) {
		if (!(await reachesWait(reach, args[0]))) return yield refused(id, args[0]);
		yield { id, value: await untilAborted(backend.complete(...args), signal) };
	},
	async *"actions.list"({ id }, { backend, signal }) {
		yield { id, value: json(await untilAborted(backend.actions.list(), signal)) };
	},
	async *"actions.run"(
		{ id, args: [name, input, options] },
		{ backend, principal, reach, signal, ended },
	) {
		if (options?.session !== undefined && !(await reach(options.session)))
			return yield refused(id, options.session);
		const run = backend.actions.run(name, input, {
			relay: { confined: principal.sessions !== "all" },
			...(options?.session === undefined ? {} : { session: options.session }),
			signal,
		});
		try {
			for await (const output of relayed(run.output, signal)) yield { id, output };
		} catch (error) {
			if (!(error instanceof LaggedError)) throw error;
			yield { id, lagged: true };
		}
		// A cancel or lag stops reading the output and its result still arrives; an action outlives
		// its connection, so a connection's end stops waiting for it.
		yield { id, value: await untilAborted(run.result, ended) };
	},
	...extensionOps,
};

function clientFrame(request: Request & ClientFrame, at: Caller): AsyncGenerator<Response> {
	switch (request.op) {
		case "sessions.open":
			return clientOps[request.op](request, at);
		case "sessions.get":
			return clientOps[request.op](request, at);
		case "sessions.list":
			return clientOps[request.op](request, at);
		case "sessions.summary":
			return clientOps[request.op](request, at);
		case "sessions.info":
			return clientOps[request.op](request, at);
		case "sessions.changes":
			return clientOps[request.op](request, at);
		case "host.list":
			return clientOps[request.op](request, at);
		case "host.watch":
			return clientOps[request.op](request, at);
		case "roles.catalogue":
			return clientOps[request.op](request, at);
		case "settings.view":
			return clientOps[request.op](request, at);
		case "settings.set":
			return clientOps[request.op](request, at);
		case "settings.reset":
			return clientOps[request.op](request, at);
		case "settings.repair":
			return clientOps[request.op](request, at);
		case "clientSettings.write":
			return clientOps[request.op](request, at);
		case "models.favorite":
			return clientOps[request.op](request, at);
		case "accounts.signIn":
			return clientOps[request.op](request, at);
		case "accounts.answer":
			return clientOps[request.op](request, at);
		case "accounts.cancel":
			return clientOps[request.op](request, at);
		case "accounts.signOut":
			return clientOps[request.op](request, at);
		case "accounts.remove":
			return clientOps[request.op](request, at);
		case "accounts.refresh":
			return clientOps[request.op](request, at);
		case "accounts.useResetCredit":
			return clientOps[request.op](request, at);
		case "accounts.history":
			return clientOps[request.op](request, at);
		case "sessions.select":
			return clientOps[request.op](request, at);
		case "sessions.rename":
			return clientOps[request.op](request, at);
		case "sessions.environment":
			return clientOps[request.op](request, at);
		case "extensions.reload":
			return clientOps[request.op](request, at);
		case "data.list":
			return clientOps[request.op](request, at);
		case "media.read":
			return clientOps[request.op](request, at);
		case "waits":
			return clientOps[request.op](request, at);
		case "complete":
			return clientOps[request.op](request, at);
		case "actions.list":
			return clientOps[request.op](request, at);
		case "actions.run":
			return clientOps[request.op](request, at);
		case "extensions.describe":
			return clientOps[request.op](request, at);
		case "extension.call":
			return clientOps[request.op](request, at);
		case "extension.watch":
			return clientOps[request.op](request, at);
		case "extension.signInAnswer":
			return clientOps[request.op](request, at);
		default:
			return unhandled(request);
	}
}

const clientScopes = { ...operationScopes.client, ...operationScopes.host };

function scopeOf(request: Dispatched): Scope {
	if (request.op === "session" && request.method === "close") return closeScope(request.args[0]);
	if (request.op === "session") return operationScopes.session[request.method];
	if (request.op === "submission") return operationScopes.submission[request.method];
	return clientScopes[request.op];
}

/** The same state is passed to every dispatch on a served connection. */
export interface DispatchConnection {
	readonly ended: AbortSignal;
	readonly maxFrameBytes: number;
	readonly protected: boolean;
	readonly accountFlows: Map<string, AbortController>;
	readonly attachments: Attachments;
}

/**
 * Answers one request: scope and protection, then validation and Session reach, then the backend.
 * The request's `signal` closes its views and cancels a sign-in; `connection.ended` also stops
 * waiting for an action's result. Neither cancels a Session run. An account flow id lives in
 * `connection.accountFlows` only while its sign-in is open on this connection.
 */
export async function* dispatch(
	backend: Backend,
	principal: Principal,
	request: Dispatched,
	signal: AbortSignal,
	connection: DispatchConnection,
): AsyncGenerator<Response> {
	const { ended, maxFrameBytes, accountFlows, attachments } = connection;
	const { id } = request;
	if (!principal.scopes.includes(scopeOf(request)))
		return yield refused(id, request.op === "session" ? request.method : request.op);
	try {
		if (
			!connection.protected &&
			(needsProtection(backend, request) || backend.requiresProtection?.(request))
		)
			return yield refused(id, "a protected connection is required");
	} catch {
		// A broken classifier is not authority to use the request or expose its error.
		return yield refused(id, "a protected connection is required");
	}
	try {
		const invalid = invalidRequest(request);
		if (invalid !== undefined) return yield { id, error: { code: "invalid", ...invalid } };
		if (request.op === "session" || request.op === "submission") {
			const reach = (session: string) => reaches(backend, principal, session, signal);
			if (!(await reach(request.session))) return yield refused(id, request.session);
			if (request.op === "session" && request.method === "complete") {
				const [wait] = request.args;
				if (!(await reachesWait(reach, wait))) return yield refused(id, wait);
			}
			yield* request.op === "session"
				? sessionFrame(backend, request, signal, attachments)
				: submissionFrame(backend, request, signal, attachments);
			return;
		}
		const reach = (session: string) => reaches(backend, principal, session, signal);
		yield* clientFrame(request, {
			backend,
			principal,
			signal,
			ended,
			reach,
			maxFrameBytes,
			accountFlows,
			attachments,
			connection,
		});
	} catch (error) {
		yield request.op.startsWith("accounts.") ? accountRefusal(id, error) : failed(id, error);
	}
}
