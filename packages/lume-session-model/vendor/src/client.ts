import type { Json, JsonSchema } from "@repo/data";
import type { AgentOpen, AgentSession, HarnessOpen } from "./agent";
import type { CompleteOutcome, SessionWaits, WaitInfo } from "./calls/calls";
import type {
	ExtensionSignInAnswer,
	ExtensionSignInAnswerResult,
	ExtensionsDescription,
	OperationOutcome,
	OperationStream,
} from "./extensions";
import type {
	DataEntry,
	MediaClient,
	SessionChange,
	SessionPage,
	SessionQuery,
	SessionSummary,
	SessionSummaryQuery,
} from "./reads";
import type { Scope } from "./scopes";
import type { Session, SessionInfo } from "./session";
import type { SettingsProblem } from "./settings";

/**
 * An action's run. Breaking out of `output`, or the `signal` given to `run`, stops reading; the
 * action keeps running. A reader that falls behind gets what was held, then `LaggedError`, and
 * `result` still arrives.
 */
export interface ActionRun {
	readonly output: AsyncIterable<string>;
	readonly result: Promise<Json>;
}

/** A rename of one Session, addressed by id without opening it. */
export interface SessionRename {
	readonly session: string;
	readonly title: string;
}

/** A rename's answer: the title as the host stored it. */
export interface SessionRenamed {
	readonly title: string;
}

/** Renaming a Session, a host's call beside the Session `Client`'s. */
export interface RenameClient {
	readonly sessions: {
		/**
		 * Sets the Session's title, its whitespace runs collapsed to one space and its ends trimmed.
		 * A title that is then empty, holds a control character or is longer than 120 code points
		 * is refused, and nothing is written. Resolves with the stored title once it is durable;
		 * `info`, `list` and `changes` may give the old title until the Session's index holds it.
		 */
		rename(input: SessionRename): Promise<SessionRenamed>;
	};
}

/** Variables by name, as a process starts with them. */
export type EnvironmentVariables = Readonly<Record<string, string>>;

/** The environment a client declares for a Session it holds open; `null` for a client without one. */
export interface SessionEnvironment {
	readonly session: string;
	readonly variables: EnvironmentVariables | null;
}

/** Declaring a Session's environment, a host's call beside the Session `Client`'s. */
export interface EnvironmentClient {
	readonly sessions: {
		/**
		 * Declares the variables the Session's processes on the host's own machine start with, and
		 * those of every Session below its root. In force at once when no client declared any since
		 * the host opened that family, and again from each input this client sends; opening or
		 * reading a Session changes nothing. Kept in the host's memory only. For a client on the
		 * host's own machine: another machine's variables name programs and folders this one lacks.
		 * A malformed name or value is refused without repeating it.
		 */
		environment(input: SessionEnvironment): Promise<void>;
	};
}

/**
 * `variables` when a process can start with them, or `null` as given: throws a `TypeError` that
 * repeats no name and no value otherwise, since the runtime's own refusal would print the value.
 */
export function checkedEnvironment(variables: unknown): EnvironmentVariables | null {
	if (variables === null) return null;
	const refuse = (why: string) => new TypeError(`An environment ${why}.`);
	if (typeof variables !== "object" || Array.isArray(variables))
		throw refuse("is a set of variables or null");
	for (const [name, value] of Object.entries(variables as Record<string, unknown>)) {
		if (name === "" || name.includes("=") || name.includes("\0"))
			throw refuse("holds a name no process can have");
		if (typeof value !== "string" || value.includes("\0"))
			throw refuse("holds a value no process can have");
	}
	return variables as EnvironmentVariables;
}

/** What one `extensions.reload()` changed, by extension id. */
export interface ExtensionsReloaded {
	/** Found for the first time by this discovery. */
	readonly loaded: readonly string[];
	/** Found again, and activated anew from their source. */
	readonly reloaded: readonly string[];
	/** No longer found. */
	readonly unloaded: readonly string[];
	/**
	 * Each change the host refused, and each extension whose source no longer loads; the version
	 * it ran before keeps serving.
	 */
	readonly failed: readonly { readonly id: string; readonly reason: string }[];
	/**
	 * Each settings owner whose files the reload read with problems, as a client sees them: a file
	 * it refused leaves the owner's last good values in force.
	 */
	readonly settings: readonly {
		readonly owner: string;
		readonly problems: readonly SettingsProblem[];
	}[];
}

/** Reloading a host's extensions, a host's call beside the Session `Client`'s. */
export interface ExtensionsReloadClient {
	readonly extensions: {
		/**
		 * Rereads the host's settings files and runs its program's extension discovery again: an
		 * extension found again reloads, a new one loads, and one whose source is gone unloads.
		 * Resolves once every change settled; a refused change is listed, never a rejection.
		 */
		reload(): Promise<ExtensionsReloaded>;
	};
}

/**
 * The Session API from outside one Session: the same interface in process (`host.connect()`,
 * an extension's `ctx.client`) and over the wire (`connect(connection, { token })` in
 * `@repo/session-client`). Every Session it returns is a handle in the sense above. `close()`
 * ends its streams, never a run.
 */
/**
 * A server's peer on whose behalf it calls: the peer's scopes, which narrow the client's own, its
 * connection, an identity only, which owns any sign-in the call starts, and whether it is confined
 * to some Sessions. A sign-in answer reaches only a flow its connection started.
 */
export interface ClientRelay {
	readonly scopes: readonly Scope[];
	readonly connection: object;
	/** The end of the peer's attendance in the named Session. Lent in process only. */
	readonly attendanceAborted?: AbortSignal;
	/**
	 * The peer reaches only some Sessions, so the host gives its calls nothing beyond them, such
	 * as the host's default checkout to a `files` call.
	 */
	readonly confined: boolean;
}

export interface Client {
	readonly sessions: {
		open(options: AgentOpen): Promise<AgentSession>;
		open(options: HarnessOpen): Promise<Session<Json, Json>>;
		get(id: string): Promise<Session<Json, Json>>;
		/**
		 * A page of the Sessions `query` matches, in id order, each row read without opening it:
		 * `{ parent }` the children of one Session, `{ root }` its whole family, `{ status }` those
		 * in a status (`waiting` for a Session whose run waits on an open wait, a clock or a child that has started). A malformed query rejects with
		 * `TypeError` in process and `invalid` over the wire (`checkedSessionQuery`).
		 */
		list(query?: SessionQuery): Promise<SessionPage>;
		/** Status counts and a bounded first page, from the same catalog snapshot. */
		summary(query: SessionSummaryQuery): Promise<SessionSummary>;
		/** One Session's row as `list` gives it, without opening it; `undefined` if never made. */
		info(id: string): Promise<SessionInfo | undefined>;
		/**
		 * The Sessions that change from now on, each as `list` gives it, until `signal` aborts or the
		 * reader leaves. Without `after`, or when the feed cannot resume from it, the first item is
		 * a `reset`: list again, then go on from its cursor.
		 */
		changes(options: {
			readonly after?: string | undefined;
			readonly signal: AbortSignal;
		}): AsyncIterable<SessionChange>;
	};
	/** A host's declared data (data, roles, presets) whose key starts with `prefix`, in key order. */
	readonly data: {
		list(query?: { readonly prefix?: string }): Promise<readonly DataEntry[]>;
	};
	/** Stored media a Session's messages name, read back under the read scope. */
	readonly media: MediaClient;
	/** A Session's open waits as the index holds them, with its projection readiness. */
	waits(query: { readonly session: string }): Promise<SessionWaits>;
	/** Reachable open waits as the index holds them, without coverage. */
	waits(query?: { readonly session?: never }): Promise<readonly WaitInfo[]>;
	waits(query?: { readonly session?: string }): Promise<SessionWaits | readonly WaitInfo[]>;
	/** A wait takes one answer: after a reconnect, completing again returns `already-completed`. */
	complete(wait: string, value: Json): Promise<CompleteOutcome>;
	readonly actions: {
		list(): Promise<
			readonly { readonly name: string; readonly description: string; readonly input: JsonSchema }[]
		>;
		run(
			name: string,
			input: Json,
			options?: {
				readonly session?: string;
				readonly signal?: AbortSignal;
				/** In process only: the server supplies its peer's reach. */
				readonly relay?: Pick<ClientRelay, "confined">;
			},
		): ActionRun;
	};
	/** The extension operations and events this client reaches; a host without extensions has none. */
	readonly extensions: {
		describe(): Promise<ExtensionsDescription>;
	};
	/** Extensions' contracts as a client reaches them: outcomes as data, never a rejection. */
	readonly extension: {
		/**
		 * Calls `operation` of `contract`, in `session` for a session-scoped one, when its `reach`
		 * names `client`; the input and each output are checked against its schemas. A Session that
		 * does not exist, or that the client does not reach, fails `no-session`. A streaming
		 * operation's value is an `OperationStream` of its outputs, ending when `signal` aborts.
		 */
		call(
			contract: string,
			operation: string,
			input: Json,
			options?: {
				readonly session?: string;
				readonly signal?: AbortSignal;
				readonly relay?: ClientRelay;
			},
		): Promise<OperationOutcome<Json | OperationStream<Json>>>;
		/**
		 * Each later emission of `event` of `contract`, live only, when its `reach` names `client`:
		 * a stream ending when `signal` aborts, the client closes or the contract's provider goes
		 * inactive. Fails `unavailable` for an event nothing serves now, `unreachable` for one out
		 * of reach.
		 */
		watch(
			contract: string,
			event: string,
			options: { readonly signal: AbortSignal },
		): Promise<OperationOutcome<OperationStream<Json>>> /**
		 * Answers the current `paste` step of a sign-in this client started; needs
		 * `credentials.manage` and, over a connection, a protected one.
		 */;
		signInAnswer(
			answer: ExtensionSignInAnswer,
			options?: { readonly relay?: ClientRelay },
		): Promise<ExtensionSignInAnswerResult>;
	};
	close(): Promise<void>;
}

/**
 * One client's attendance in each Session. Overlapping handles share a signal so an open followed
 * by release of the previous handle can replace it without interrupting attendance.
 */
export class AttendanceLifetimes {
	readonly #held = new Map<string, { controller: AbortController; count: number }>();

	attach(id: string): void {
		const held = this.#held.get(id);
		if (held) held.count++;
		else this.#held.set(id, { controller: new AbortController(), count: 1 });
	}

	signal(id: string): AbortSignal | undefined {
		return this.#held.get(id)?.controller.signal;
	}

	detach(id: string): void {
		const held = this.#held.get(id);
		if (!held || --held.count > 0) return;
		this.#held.delete(id);
		held.controller.abort();
	}
}
