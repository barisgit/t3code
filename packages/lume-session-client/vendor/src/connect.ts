import type { Json } from "@repo/data";
import type {
	AccountsClient,
	ActionRun,
	AgentOpen,
	AgentSession,
	Client,
	CompleteOutcome,
	EnvironmentVariables,
	ExtensionsReloadClient,
	HarnessOpen,
	HostDataClient,
	RenameClient,
	RoleCatalogueClient,
	SelectionClient,
	Session,
	SessionChange,
	SessionInfo,
	SessionPage,
	SessionQuery,
	SessionRename,
	SessionRenamed,
	SessionSelect,
	SessionSummary,
	SessionSummaryQuery,
	SessionWaits,
	SettingsClient,
	WaitInfo,
} from "@repo/session-model";
import {
	type ClientFrame,
	type ClientOp,
	type ClientValue,
	type Connection,
	protocolVersion,
	RemoteError,
} from "@repo/wire";
import { type ClientLimits, clientLimits } from "./limits";
import { Link } from "./link";
import { RemoteSession } from "./remote-session";
import { ConnectError, unwrap } from "./request";

/** One client operation; its value is what the server's dispatch encoded for it (`ClientValue`). */
async function call<Op extends ClientOp>(
	link: Link,
	frame: Extract<ClientFrame, { readonly op: Op }>,
): Promise<ClientValue<Op>> {
	return (await link.call(frame)) as ClientValue<Op>;
}

/** An observation can read or end its own reads; it does not attend a Session. */
export type SessionObservation = Pick<
	Session<Json, Json>,
	| "id"
	| "info"
	| "inbox"
	| "waits"
	| "children"
	| "history"
	| "events"
	| "watch"
	| "page"
	| "running"
	| "calls"
	| "close"
>;

class RemoteSessions {
	readonly #link: Link;

	constructor(link: Link) {
		this.#link = link;
	}

	open(options: AgentOpen): Promise<AgentSession>;
	open(options: HarnessOpen): Promise<Session<Json, Json>>;
	async open(options: AgentOpen | HarnessOpen): Promise<Session<never, unknown>> {
		const info = await call(this.#link, { op: "sessions.open", args: [options] });
		return this.#handle<never, unknown>(info);
	}

	/** Rejects with `RemoteError` (`unauthorized`) for a Session that is absent or out of reach. */
	async get(id: string): Promise<Session<Json, Json>> {
		return this.#handle(await call(this.#link, { op: "sessions.get", args: [id] }));
	}

	observe(id: string): Promise<SessionObservation> {
		return Promise.resolve(new RemoteSession(this.#link, id));
	}

	async #handle<I = Json, O = Json>(opened: ClientValue<"sessions.get">) {
		const session = new RemoteSession<I, O>(this.#link, opened.info.id, opened.attachment);
		await this.#link.declare(opened.info.id, opened.attachment);
		return session;
	}

	/** The server checks the query (`invalid`) and filters it by the principal's reach. */
	async list(query?: SessionQuery): Promise<SessionPage> {
		return call(this.#link, { op: "sessions.list", args: query === undefined ? [] : [query] });
	}

	/** The server answers both parts from the same reachable snapshot. */
	summary(query: SessionSummaryQuery): Promise<SessionSummary> {
		return call(this.#link, { op: "sessions.summary", args: [query] });
	}

	/** `undefined` for a Session never made, told only to a principal that may know the id. */
	async info(id: string): Promise<SessionInfo | undefined> {
		return (await call(this.#link, { op: "sessions.info", args: [id] })) ?? undefined;
	}

	/**
	 * The feed's items the principal may see. A lost connection throws `ConnectError` after the
	 * items received; follow again with `after` set to the last cursor read.
	 */
	changes(options: {
		readonly after?: string | undefined;
		readonly signal: AbortSignal;
	}): AsyncIterable<SessionChange> {
		const { signal, ...sent } = options;
		return this.#link.changes({ op: "sessions.changes", args: [sent] }, signal);
	}

	/** Resolves once the choice is recorded in the Session's log; a host serves it. */
	async select(options: SessionSelect): Promise<void> {
		await call(this.#link, {
			op: "sessions.select",
			attachment: this.#link.attachment(options.session),
			args: [options],
		});
	}

	rename(input: SessionRename): Promise<SessionRenamed> {
		return Promise.resolve().then(() =>
			call(this.#link, {
				op: "sessions.rename",
				attachment: this.#link.attachment(input.session),
				args: [input],
			}),
		);
	}
}

class RemoteClient
	implements
		Client,
		HostDataClient,
		SettingsClient,
		SelectionClient,
		RenameClient,
		ExtensionsReloadClient,
		AccountsClient,
		RoleCatalogueClient
{
	readonly accounts: AccountsClient["accounts"];
	readonly roles: RoleCatalogueClient["roles"];
	readonly host: HostDataClient["host"];
	readonly settings: SettingsClient["settings"];
	readonly clientSettings: SettingsClient["clientSettings"];
	readonly models: SettingsClient["models"];
	readonly sessions: RemoteSessions;
	readonly actions: Client["actions"];
	readonly data: Client["data"];
	readonly media: Client["media"];
	readonly extensions: Client["extensions"] & ExtensionsReloadClient["extensions"];
	readonly extension: Client["extension"];
	readonly ended: Promise<ConnectError | undefined>;
	readonly #link: Link;

	constructor(link: Link) {
		this.#link = link;
		this.ended = link.endedWith;
		this.sessions = new RemoteSessions(link);
		this.roles = { catalogue: (query) => call(link, { op: "roles.catalogue", args: [query] }) };
		this.host = {
			list: (options) => call(link, { op: "host.list", args: [options] }),
			watch: ({ signal, ...sent }) => link.changes({ op: "host.watch", args: [sent] }, signal),
		};
		this.settings = {
			view: (options) => call(link, { op: "settings.view", args: [options] }),
			set: (options) => call(link, { op: "settings.set", args: [options] }),
			reset: (options) => call(link, { op: "settings.reset", args: [options] }),
			repair: (options) => call(link, { op: "settings.repair", args: [options] }),
		};
		this.clientSettings = {
			write: (options) => call(link, { op: "clientSettings.write", args: [options] }),
		};
		this.models = { favorite: (options) => call(link, { op: "models.favorite", args: [options] }) };
		this.accounts = {
			signIn: ({ signal, ...sent }) => link.signIn({ op: "accounts.signIn", args: [sent] }, signal),
			answer: (options) => call(link, { op: "accounts.answer", args: [options] }),
			cancel: (options) => call(link, { op: "accounts.cancel", args: [options] }),
			signOut: (options) => call(link, { op: "accounts.signOut", args: [options] }),
			remove: (options) => call(link, { op: "accounts.remove", args: [options] }),
			refresh: (options) => call(link, { op: "accounts.refresh", args: [options] }),
			useResetCredit: (options) => call(link, { op: "accounts.useResetCredit", args: [options] }),
			history: (options) => call(link, { op: "accounts.history", args: [options] }),
		};
		this.data = {
			list: (...args) => call(link, { op: "data.list", args }),
		};
		this.media = {
			read: async (query) =>
				Uint8Array.from(atob(await call(link, { op: "media.read", args: [query] })), (character) =>
					character.charCodeAt(0),
				),
		};
		this.extensions = {
			describe: () => call(link, { op: "extensions.describe", args: [] }),
			reload: () => call(link, { op: "extensions.reload", args: [] }),
		};
		this.extension = {
			// Only the Session crosses: the server relays a call as its own connection, so a `relay`
			// given here names nothing the server knows.
			call: (contract, operation, input, { signal, session } = {}) =>
				link.operation(
					{
						op: "extension.call",
						args: [contract, operation, input, session === undefined ? {} : { session }],
					},
					signal,
				),
			// A watch's value is always a stream; only its refusal is a value frame.
			watch: (contract, event, { signal }) =>
				link.operation({ op: "extension.watch", args: [contract, event] }, signal) as ReturnType<
					Client["extension"]["watch"]
				>,
			signInAnswer: (answer) => call(link, { op: "extension.signInAnswer", args: [answer] }),
		};
		this.actions = {
			list: () => call(link, { op: "actions.list", args: [] }),
			run: (name, input, { session, signal } = {}): ActionRun => {
				const sent = session === undefined ? {} : { session };
				const run = link.output({ op: "actions.run", args: [name, input, sent] }, signal);
				// Read on demand, so a result nobody reads is never an unobserved rejection.
				return {
					output: run.output,
					get result() {
						return run.outcome.then((outcome) => unwrap(outcome) as ClientValue<"actions.run">);
					},
				};
			},
		};
	}

	waits(query: { readonly session: string }): Promise<SessionWaits>;
	waits(query?: { readonly session?: never }): Promise<readonly WaitInfo[]>;
	waits(query?: { readonly session?: string }): Promise<SessionWaits | readonly WaitInfo[]>;
	waits(...args: Parameters<Client["waits"]>) {
		return call(this.#link, { op: "waits", args });
	}

	complete(...args: Parameters<Client["complete"]>): Promise<CompleteOutcome> {
		return call(this.#link, { op: "complete", args });
	}

	/** Ends the connection and its streams, never a run. */
	close(): Promise<void> {
		return this.#link.close();
	}
}

/**
 * What `connect` answers: the Session API with the host reads, settings, selection, accounts
 * and role catalogue the wire serves.
 */
export type ConnectedClient = Client & {
	readonly sessions: { observe(id: string): Promise<SessionObservation> };
} & HostDataClient &
	SettingsClient &
	SelectionClient &
	RenameClient &
	ExtensionsReloadClient &
	AccountsClient &
	RoleCatalogueClient & {
		/**
		 * Settles once the connection ended: with the `ConnectError` that ended it when it was lost,
		 * or `undefined` when this client closed it. A lost client stays lost; connect again. Absent
		 * on a client with no connection to lose, such as an in-process host's.
		 */
		readonly ended?: Promise<ConnectError | undefined>;
	};

/**
 * The Session API over a framed connection, data only. It says `hello` with the protocol version
 * and `token`, and refuses a server that speaks another version (`ConnectError` with `version`) or
 * names no principal for the token (`unauthorized`); every unsuccessful `connect`, an aborted
 * `signal` included, closes `connection`. Leaving an observation stream stops its reader;
 * leaving a sign-in stream cancels the flow. `abort()` and `withdraw()` cancel Session work.
 * `close()` ends the connection and its streams, never a run. A `send` whose frame had not reached
 * the server may be lost with it, so a program awaits
 * admission before it closes. After a lost connection a call rejects with `ConnectError`
 * (`unreachable`): connect again, observe earlier sends by key, and resume a Session's
 * `events({ after })` with the `cursor` of the last recorded event read.
 */
export async function connect(
	connection: Connection,
	options: {
		readonly token: string;
		readonly signal?: AbortSignal;
		readonly limits?: Partial<ClientLimits>;
		/**
		 * Declared for each Session this client opens, gets or forks, before its handle is given:
		 * the variables the Session's processes on the host's machine start with, or `null` for a
		 * client that has none. Only for a client on the host's own machine, whose `PATH` and
		 * folders are the host's too. Without it nothing is declared.
		 */
		readonly environment?: EnvironmentVariables | null;
		/** Told once when the server refuses a declaration, as one that does not know it does. */
		readonly environmentRefused?: (error: RemoteError) => void;
	},
): Promise<ConnectedClient> {
	let link: Link | undefined;
	const abort = () => {
		link?.close().catch(() => undefined);
	};
	try {
		const limits = clientLimits(options.limits);
		const { environment, environmentRefused: refused } = options;
		const connected = new Link(
			connection,
			limits.feedBufferBytes,
			environment === undefined
				? undefined
				: { variables: environment, ...(refused && { refused }) },
		);
		link = connected;
		options.signal?.addEventListener("abort", abort, { once: true });
		options.signal?.throwIfAborted();
		const hello = await connected.outcome({
			op: "hello",
			version: protocolVersion,
			token: options.token,
		});
		if ("error" in hello) {
			if (hello.error instanceof RemoteError && hello.error.code === "version")
				throw new ConnectError("version", hello.error.message);
			if (hello.error instanceof RemoteError)
				throw new ConnectError("unauthorized", hello.error.message);
			throw hello.error;
		}
		options.signal?.throwIfAborted();
		return new RemoteClient(connected);
	} catch (error) {
		// The caller got no client to close, so a connect that fails closes what it was given.
		await (link?.close() ?? connection.close()).catch(() => undefined);
		throw error;
	} finally {
		options.signal?.removeEventListener("abort", abort);
	}
}
