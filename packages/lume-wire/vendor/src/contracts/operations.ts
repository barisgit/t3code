import type { Json, JsonSchema } from "@repo/data";
import type { FoldPage } from "@repo/fold";
import type {
	AccountHistoryPage,
	AccountsAnswer,
	AccountsFlow,
	AccountsHistory,
	AccountsSignIn,
	AccountTarget,
	AgentOpen,
	CallRecord,
	CallsQuery,
	CancelCallOutcome,
	ClientOp,
	ClientSettingsWrite,
	CloseOptions,
	CompactOptions,
	CompactResult,
	CompleteOutcome,
	DataEntry,
	Entry,
	EventsOptions,
	ExtensionSignInAnswer,
	ExtensionSignInAnswerResult,
	ExtensionsDescription,
	ExtensionsReloaded,
	HarnessOpen,
	HostDataChange,
	HostDataList,
	HostDataOp,
	HostDataPage,
	HostDataWatch,
	InboxItem,
	MediaQuery,
	ModelsFavorite,
	OperationOutcome,
	OwnerSnapshot,
	PageOptions,
	Receipt,
	RecoverOutcome,
	ResetCreditOutcome,
	ResolveOutcome,
	RoleCatalogue,
	RoleCatalogueQuery,
	RunningSelection,
	SendOptions,
	SessionChange,
	SessionEnvironment,
	SessionEvent,
	SessionInfo,
	SessionOp,
	SessionPage,
	SessionQuery,
	SessionRename,
	SessionRenamed,
	SessionSelect,
	SessionSummary,
	SessionSummaryQuery,
	SessionWaits,
	SettingsOwner,
	SettingsReset,
	SettingsSet,
	SettingsView,
	SettingsWritten,
	SignInProgress,
	SubmissionOp,
	WaitInfo,
	WatchItem,
	WatchOptions,
} from "@repo/session-model";
import type { ErrorBody } from "../frames";

/**
 * The protocol a hello names. A Session event stream can end with `lagged`, action output with a
 * `lagged` frame before its result, and an operation stream with a `lagged` failure; a Call its
 * body detached (a service) reads `detached`, so a client tells it from work it waits on; a peer
 * speaking another version is refused before dispatch.
 */
export const protocolVersion = 24;

/** @asType integer
 * @minimum 0
 * @maximum 9007199254740991
 */
export type RequestId = number;

export type HostDataWatchOptions = Omit<HostDataWatch, "signal">;

/** Explicit handle returned by open, get and fork on its owning connection. */
export interface SessionAttachment {
	readonly info: SessionInfo;
	readonly attachment: string;
}

type SessionRead =
	| "info"
	| "inbox"
	| "waits"
	| "children"
	| "history"
	| "events"
	| "watch"
	| "page"
	| "running"
	| "calls";
type SubmissionRead = "accepted" | "result" | "events";
type Attachment<M, R> = M extends R
	? { readonly attachment?: string }
	: { readonly attachment: string };

export type SessionRequest<M extends SessionOp, A> = {
	readonly op: "session";
	readonly session: string;
	readonly method: M;
	readonly args: A;
} & Attachment<M, SessionRead>;
export type SubmissionRequest<M extends SubmissionOp> = {
	readonly op: "submission";
	readonly session: string;
	readonly key: string;
	readonly method: M;
} & Attachment<M, SubmissionRead>;
type CatalogRequest<Op, A> = { readonly op: Op; readonly args: A };

export type ClientRequest<Op extends ClientOp | HostDataOp, A> = Op extends
	| "sessions.select"
	| "sessions.rename"
	| "sessions.environment"
	? CatalogRequest<Op, A> & { readonly attachment: string }
	: CatalogRequest<Op, A>;

/**
 * How the result crosses; streamed action output still ends with its result, after `lagged` when
 * the output ended because its reader fell behind. An `operation` is an extension's outcome: one
 * `value`, or `opened`, its items as `outcome` frames, then `end`.
 */
export type Answer =
	| "value"
	| "stream"
	| "watch"
	| "changes"
	| "session"
	| "submission"
	| "admission"
	| "output"
	| "operation";

type Reply<A extends Answer, V> = { readonly id: RequestId } & (
	| { readonly error: ErrorBody }
	| (A extends "stream"
			? { readonly event: SessionEvent } | { readonly end: true }
			: A extends "watch"
				? WatchItem | { readonly end: true }
				: A extends "changes"
					? { readonly change: V } | { readonly end: true }
					: A extends "output"
						? { readonly output: string } | { readonly lagged: true } | { readonly value: V }
						: A extends "operation"
							?
									| { readonly value: V }
									| { readonly opened: true }
									| { readonly outcome: OperationOutcome<Json> }
									| { readonly end: true }
							: { readonly value: V })
);
interface Operation<A extends Answer, R, V = never> {
	readonly answer: A;
	readonly request: R & { readonly id: RequestId };
	readonly response: Reply<A, V>;
}
type SessionOperation<M extends SessionOp, A, V = null, Kind extends Answer = "value"> = Operation<
	Kind,
	SessionRequest<M, A>,
	V
>;
type SubmissionOperation<
	M extends SubmissionOp,
	V = null,
	Kind extends Answer = "value",
> = Operation<Kind, SubmissionRequest<M>, V>;
type ClientOperation<
	Op extends ClientOp | HostDataOp,
	A,
	V,
	Kind extends Answer = "value",
> = Operation<Kind, ClientRequest<Op, A>, V>;

/**
 * The named wire contracts: one declaration owns the request, answer kind and reply of each
 * operation. JSON Schema is generated from this map, not authored beside it. Leaf API types
 * own data; the type-compatibility fixture guards every operation signature; only handle/admission/void crossings are different on the wire.
 */
export interface WireOperations {
	readonly hello: Operation<
		"value",
		{ readonly op: "hello"; readonly version: number; readonly token: string },
		typeof protocolVersion
	>;
	readonly cancel: Operation<"value", { readonly op: "cancel"; readonly stream: RequestId }, null>;
	readonly "session.info": SessionOperation<"info", readonly [], SessionInfo>;
	readonly "session.send": SessionOperation<
		"send",
		readonly [Json, (SendOptions | undefined)?],
		Receipt,
		"admission"
	>;
	readonly "session.submission": SessionOperation<
		"submission",
		readonly [string],
		string,
		"submission"
	>;
	readonly "session.inbox": SessionOperation<"inbox", readonly [], readonly InboxItem[]>;
	readonly "session.waits": SessionOperation<"waits", readonly [], readonly WaitInfo[]>;
	readonly "session.complete": SessionOperation<
		"complete",
		readonly [string, Json],
		CompleteOutcome
	>;
	readonly "session.children": SessionOperation<"children", readonly [], readonly SessionInfo[]>;
	readonly "session.history": SessionOperation<
		"history",
		readonly [({ readonly after?: number; readonly limit?: number } | undefined)?],
		readonly Entry[]
	>;
	readonly "session.events": SessionOperation<
		"events",
		readonly [(Omit<EventsOptions, "signal"> | undefined)?],
		never,
		"stream"
	>;
	readonly "session.watch": SessionOperation<
		"watch",
		readonly [Omit<WatchOptions, "signal">],
		never,
		"watch"
	>;
	readonly "session.page": SessionOperation<"page", readonly [PageOptions], FoldPage>;
	readonly "session.running": SessionOperation<"running", readonly [], RunningSelection | null>;
	readonly "session.calls": SessionOperation<
		"calls",
		readonly [(CallsQuery | undefined)?],
		readonly CallRecord[]
	>;
	readonly "session.cancelCall": SessionOperation<
		"cancelCall",
		readonly [string, string],
		CancelCallOutcome
	>;
	readonly "session.stop": SessionOperation<"stop", readonly [string]>;
	readonly "session.resolve": SessionOperation<"resolve", readonly [string, Json], ResolveOutcome>;
	readonly "session.recover": SessionOperation<
		"recover",
		readonly ["resume" | "cancel"],
		RecoverOutcome
	>;
	readonly "session.compact": SessionOperation<
		"compact",
		readonly [(CompactOptions | undefined)?],
		CompactResult
	>;
	readonly "session.fork": SessionOperation<
		"fork",
		readonly [({ readonly atSeq?: number; readonly id?: string } | undefined)?],
		SessionAttachment,
		"session"
	>;
	readonly "session.abort": SessionOperation<"abort", readonly []>;
	/** With `stop`, answered once the Session's work stopped (`CloseOptions`); needs `abort`'s scope. */
	readonly "session.close": SessionOperation<"close", readonly [(CloseOptions | undefined)?]>;
	readonly "submission.accepted": SubmissionOperation<"accepted", Receipt>;
	readonly "submission.result": SubmissionOperation<"result", Json>;
	readonly "submission.events": SubmissionOperation<"events", never, "stream">;
	readonly "submission.withdraw": SubmissionOperation<"withdraw", "withdrawn" | "already-consumed">;
	readonly "submission.abort": SubmissionOperation<"abort">;
	readonly "sessions.open": ClientOperation<
		"sessions.open",
		readonly [AgentOpen | HarnessOpen],
		SessionAttachment,
		"session"
	>;
	readonly "sessions.get": ClientOperation<
		"sessions.get",
		readonly [string],
		SessionAttachment,
		"session"
	>;
	readonly "sessions.list": ClientOperation<
		"sessions.list",
		readonly [(SessionQuery | undefined)?],
		SessionPage
	>;
	readonly "sessions.summary": ClientOperation<
		"sessions.summary",
		readonly [SessionSummaryQuery],
		SessionSummary
	>;
	readonly "sessions.info": ClientOperation<"sessions.info", readonly [string], SessionInfo | null>;
	readonly "sessions.changes": ClientOperation<
		"sessions.changes",
		readonly [{ readonly after?: string | undefined }],
		SessionChange,
		"changes"
	>;
	readonly "host.list": ClientOperation<"host.list", readonly [HostDataList], HostDataPage>;
	readonly "roles.catalogue": ClientOperation<
		"roles.catalogue",
		readonly [RoleCatalogueQuery],
		RoleCatalogue
	>;
	readonly "host.watch": ClientOperation<
		"host.watch",
		readonly [HostDataWatchOptions],
		HostDataChange,
		"changes"
	>;
	readonly "settings.view": ClientOperation<
		"settings.view",
		readonly [SettingsView],
		OwnerSnapshot
	>;
	readonly "settings.set": ClientOperation<"settings.set", readonly [SettingsSet], SettingsWritten>;
	readonly "settings.reset": ClientOperation<
		"settings.reset",
		readonly [SettingsReset],
		SettingsWritten
	>;
	readonly "settings.repair": ClientOperation<
		"settings.repair",
		readonly [SettingsOwner],
		SettingsWritten
	>;
	readonly "clientSettings.write": ClientOperation<
		"clientSettings.write",
		readonly [ClientSettingsWrite],
		SettingsWritten
	>;
	readonly "models.favorite": ClientOperation<
		"models.favorite",
		readonly [ModelsFavorite],
		SettingsWritten
	>;
	/**
	 * A host-run sign-in: every item is `{ flowId, step }`, the first answering at once, and the
	 * stream ends after `done` or `failed`. The flow is bound to this connection; its cancel frame
	 * or the connection's close cancels it.
	 */
	readonly "accounts.signIn": ClientOperation<
		"accounts.signIn",
		readonly [Omit<AccountsSignIn, "signal">],
		SignInProgress,
		"changes"
	>;
	/**
	 * Answers a `paste` step once on a protected connection.
	 * Another connection's flow is `not-found`.
	 */
	readonly "accounts.answer": ClientOperation<"accounts.answer", readonly [AccountsAnswer], null>;
	readonly "accounts.cancel": ClientOperation<"accounts.cancel", readonly [AccountsFlow], null>;
	readonly "accounts.signOut": ClientOperation<"accounts.signOut", readonly [AccountTarget], null>;
	readonly "accounts.remove": ClientOperation<"accounts.remove", readonly [AccountTarget], null>;
	readonly "accounts.refresh": ClientOperation<"accounts.refresh", readonly [AccountTarget], null>;
	readonly "accounts.useResetCredit": ClientOperation<
		"accounts.useResetCredit",
		readonly [AccountTarget],
		ResetCreditOutcome
	>;
	readonly "accounts.history": ClientOperation<
		"accounts.history",
		readonly [AccountsHistory],
		AccountHistoryPage
	>;
	/** Answers `null` once the choice is recorded; reached as a send to that Session. */
	readonly "sessions.select": ClientOperation<"sessions.select", readonly [SessionSelect], null>;
	/** Answers the stored title once it is durable; reached as a manage of that Session. */
	readonly "sessions.rename": ClientOperation<
		"sessions.rename",
		readonly [SessionRename],
		SessionRenamed
	>;
	/** Answers once the backend took the declaration; its refusals repeat no name and no value. */
	readonly "sessions.environment": ClientOperation<
		"sessions.environment",
		readonly [SessionEnvironment],
		null
	>;
	/** Answers once every change of the pass settled; a refused change is listed, not an error. */
	readonly "extensions.reload": ClientOperation<
		"extensions.reload",
		readonly [],
		ExtensionsReloaded
	>;
	readonly "data.list": ClientOperation<
		"data.list",
		readonly [({ readonly prefix?: string } | undefined)?],
		readonly DataEntry[]
	>;
	/** Answers the bytes as base64, at most `MEDIA_READ_MAX_BYTES` of them. */
	readonly "media.read": ClientOperation<"media.read", readonly [MediaQuery], string>;
	readonly waits: ClientOperation<
		"waits",
		readonly [({ readonly session?: string } | undefined)?],
		SessionWaits | readonly WaitInfo[]
	>;
	readonly complete: ClientOperation<"complete", readonly [string, Json], CompleteOutcome>;
	readonly "actions.list": ClientOperation<
		"actions.list",
		readonly [],
		readonly { readonly name: string; readonly description: string; readonly input: JsonSchema }[]
	>;
	readonly "actions.run": ClientOperation<
		"actions.run",
		readonly [string, Json, ({ readonly session?: string } | undefined)?],
		Json,
		"output"
	>;
	readonly "extensions.describe": ClientOperation<
		"extensions.describe",
		readonly [],
		ExtensionsDescription
	>;
	readonly "extension.call": ClientOperation<
		"extension.call",
		readonly [string, string, Json, ({ readonly session?: string } | undefined)?],
		OperationOutcome<Json>,
		"operation"
	>;
	readonly "extension.watch": ClientOperation<
		"extension.watch",
		readonly [string, string],
		OperationOutcome<Json>,
		"operation"
	>;
	readonly "extension.signInAnswer": ClientOperation<
		"extension.signInAnswer",
		readonly [ExtensionSignInAnswer],
		ExtensionSignInAnswerResult
	>;
}

export type OperationName = keyof WireOperations;
export type OperationRequest<N extends OperationName> = WireOperations[N]["request"];
export type OperationResponse<N extends OperationName> = WireOperations[N]["response"];
export type OperationValue<N extends OperationName> = Extract<
	OperationResponse<N>,
	{ readonly value: unknown }
>["value"];
