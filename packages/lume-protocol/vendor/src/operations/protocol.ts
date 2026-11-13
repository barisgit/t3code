import type {
	AppEventCursor,
	AppObserveResult,
	AppSubscribeResult,
	AppUnsubscribeResult,
	SubscriptionId,
} from "../catalogs/app-events";
import type {
	CommandCompleteInput,
	CommandCompleteResult,
	CommandInvokeRequest,
	CommandInvokeResult,
	CommandObserveInput,
	CommandObserveResult,
	CommandSubscribeInput,
	CommandSubscribeResult,
	CommandUnsubscribeInput,
	CommandUnsubscribeResult,
} from "../catalogs/commands";
import { COLLECTION_OPERATIONS, type CollectionOperationMap } from "../collections/collections";
import type {
	AssetIngestResult,
	AssetRange,
	AssetRef,
	AssetResolveResult,
	AssetScope,
	InlineAssetSource,
} from "../primitives/assets";
import type { JsonValue } from "../primitives/json";
import type { ProtocolMessage } from "../primitives/messages";
import type { SkillReference } from "../primitives/skill-reference";
import type {
	TrustDecision,
	TrustRequiredResult,
	TrustScope,
	TrustStatus,
	WorkspaceCompleteInput,
	WorkspaceCompleteResult,
	WorkspaceDescriptor,
	WorkspaceRef,
} from "../primitives/workspace";
import type {
	AttachmentSnapshot,
	EntryId,
	EntryPage,
	EntryPageCursor,
	EventCursor,
	SessionConfig,
	SessionConfigPatch,
	SessionDescriptor,
	SessionEntryKind,
	SessionFamilyPage,
	SessionId,
	SessionListScope,
	SessionPage,
	SessionPageCursor,
} from "../session/session";
import type { SessionNavigateInput, SessionNavigateResult, SessionTree } from "../session/tree";
import type {
	CompletionCancelResult,
	CompletionResult,
	UiActionResult,
	UiCapability,
	UiOverlayResult,
	UiOverlayTransition,
	UiRespondResult,
} from "../ui";
import type { ProtocolError } from "./errors";
import type { ItemOperations } from "./items";
import type { AppLaunchResult, EnsureSessionResult, LaunchRefusal } from "./launch";
import type {
	SessionDetachResult,
	SessionKillCallResult,
	SessionObserveResult,
	SessionSendAssetFailureResult,
	SessionSendResult,
	SessionUpdateConfigResult,
} from "./results";
import type { Scope } from "./scopes";
import type { SessionChoice, SessionChooseResult, SessionModelsResult } from "./session-choice";
import type { AppLeaveResult, LeaveIntent, SessionControlOperations } from "./session-control";
import type {
	SessionReadOutputInput,
	SessionReadOutputResult,
	SessionShellResult,
	SessionStopShellResult,
} from "./session-io";

/** Integer compatibility major; a change the previous major misreads bumps it (refused at hello). */
export const PROTOCOL_VERSION = 5;

/** Additive wire evolution, counted across majors; an absent hello minor means zero. */
export const PROTOCOL_MINOR = 11;

export const OPERATION_NAMES = [
	"app.hello",
	"app.ping",
	"app.launch",
	"app.leave",
	"app.checkLaunch",
	"app.ensureSession",
	"app.subscribe",
	"app.catalogPage",
	"app.observe",
	"app.unsubscribe",
	"command.subscribe",
	"command.observe",
	"command.unsubscribe",
	"command.complete",
	"command.invoke",
	"workspace.resolve",
	"workspace.trust.get",
	"workspace.trust.set",
	"workspace.complete",
	"asset.ingest",
	"asset.resolve",
	"session.list",
	"session.search",
	"session.create",
	"session.fork",
	"session.tree",
	"session.navigate",
	"session.rename",
	"session.get",
	"session.entries",
	"session.attach",
	"session.observe",
	"session.detach",
	"session.send",
	"session.withdrawQueued",
	"session.updateConfig",
	"session.models",
	"session.choose",
	"session.abort",
	"session.stop",
	"session.skipPreparation",
	"session.killCall",
	"session.readOutput",
	"session.shell",
	"session.stopShell",
	...COLLECTION_OPERATIONS,
	"items.list",
	"items.get",
	"items.answer",
	"items.dismiss",
	"completion.complete",
	"completion.cancel",
	"ui.respond",
	"ui.action",
	"ui.overlay",
] as const;

export type OperationName = (typeof OPERATION_NAMES)[number];
export type StreamingOperationName = "session.observe" | "app.observe" | "command.observe";
export type FiniteOperationName = Exclude<OperationName, StreamingOperationName>;

export interface ClientIdentity {
	readonly name: string;
	readonly version: string;
}

export interface HelloInput {
	readonly proposedVersion: number;
	readonly capabilities: readonly string[];
	readonly client?: ClientIdentity;
}

export interface HelloResult {
	readonly version: number;
	/** Additive contract revision; older producers may omit it. */
	readonly minor?: number;
	readonly capabilities: readonly string[];
	/** The scopes this connection holds, so a client omits controls it cannot use. Minor 5. */
	readonly scopes?: readonly Scope[];
}

export interface WorkspaceResolveResult {
	readonly workspace: WorkspaceDescriptor;
	readonly trust: TrustStatus;
}

export interface WorkspaceTrustResult {
	readonly workspace: WorkspaceDescriptor;
	readonly trust: TrustStatus;
}

type Operation<TInput, TResult> = {
	readonly input: TInput;
	readonly result: TResult;
};

/** The current operation vocabulary. Field evolution within each value is additive. */
export interface OperationMap {
	/** Item operations are declared in `./items`; the schema generator cannot read an inherited member. */
	readonly "items.list": ItemOperations["items.list"];
	readonly "items.get": ItemOperations["items.get"];
	readonly "items.answer": ItemOperations["items.answer"];
	readonly "items.dismiss": ItemOperations["items.dismiss"];
	/** Collection operations are declared in `../collections/collections`; the schema generator cannot read an inherited member. */
	readonly "collection.open": CollectionOperationMap["collection.open"];
	readonly "collection.setQuery": CollectionOperationMap["collection.setQuery"];
	readonly "collection.window": CollectionOperationMap["collection.window"];
	readonly "collection.changes": CollectionOperationMap["collection.changes"];
	readonly "collection.summary": CollectionOperationMap["collection.summary"];
	readonly "collection.cancel": CollectionOperationMap["collection.cancel"];
	readonly "collection.close": CollectionOperationMap["collection.close"];
	/**
	 * Declares the connection's launch: one bounded, versioned document whose schema the host
	 * defines. A connection declares at most one; the launch operations below address it.
	 */
	readonly "app.launch": Operation<{ readonly launch: JsonValue }, AppLaunchResult>;
	/**
	 * Tells the host how this connection leaves; see {@link AppLeaveResult}. It applies to every
	 * attachment the connection holds and does not close the connection. A connection that ends
	 * without it is treated as `detach`.
	 */
	readonly "app.leave": Operation<{ readonly intent: LeaveIntent }, AppLeaveResult>;
	readonly "app.checkLaunch": Operation<
		Record<string, never>,
		{ readonly refusal?: LaunchRefusal }
	>;
	/**
	 * Readiness for the connection's launch. `id` is the id of the Session this creates when the
	 * launch makes a new one, randomly minted by the client and reserved for this ensure and its
	 * retries (an existing copy is an earlier attempt of this ensure), so it can route creation (see
	 * `session.create`); a launch that selects an existing Session ignores it, opens nothing, and
	 * the ready result names that Session and its family root for the client to attach on its own
	 * route. With `restore`, `id` is a Session the client already ensured on a connection since
	 * replaced, and the ready result is that Session whatever the launch selects; a Session that
	 * no longer exists is selected as without `restore`. A peer below the `ensureRestore` feature's minor
	 * ignores the flag, so a client checks the minor its hello reported before relying on it.
	 */
	readonly "app.ensureSession": Operation<
		{
			readonly requireCredentials?: boolean;
			readonly id?: SessionId;
			readonly restore?: boolean;
		},
		EnsureSessionResult
	>;
	readonly "app.hello": Operation<HelloInput, HelloResult>;
	/** Answered without effect, before or after `app.hello`; a network client's liveness probe. */
	readonly "app.ping": Operation<Record<string, never>, Record<string, never>>;
	readonly "app.subscribe": Operation<
		{
			readonly limit?: number;
			readonly sessionScope?: "flat" | "roots";
			/** False returns app state and an event cursor without historical Session discovery. */
			readonly includeHistory?: boolean;
		},
		AppSubscribeResult
	>;
	/** Historical catalog reads inherit the snapshot's host-owned discovery policy. */
	readonly "app.catalogPage": Operation<
		{
			readonly limit?: number;
			readonly cursor?: SessionPageCursor;
			readonly scope?: SessionListScope;
		},
		SessionPage
	>;
	readonly "app.observe": Operation<
		{ readonly subscriptionId: SubscriptionId; readonly cursor: AppEventCursor },
		AppObserveResult
	>;
	readonly "app.unsubscribe": Operation<
		{ readonly subscriptionId: SubscriptionId },
		AppUnsubscribeResult
	>;
	readonly "command.subscribe": Operation<CommandSubscribeInput, CommandSubscribeResult>;
	readonly "command.observe": Operation<CommandObserveInput, CommandObserveResult>;
	readonly "command.unsubscribe": Operation<CommandUnsubscribeInput, CommandUnsubscribeResult>;
	readonly "command.complete": Operation<CommandCompleteInput, CommandCompleteResult>;
	readonly "command.invoke": Operation<CommandInvokeRequest, CommandInvokeResult>;
	readonly "workspace.resolve": Operation<{ readonly input: string }, WorkspaceResolveResult>;
	readonly "workspace.trust.get": Operation<
		{ readonly workspace: WorkspaceRef },
		WorkspaceTrustResult
	>;
	readonly "asset.ingest": Operation<
		{ readonly scope: AssetScope; readonly source: InlineAssetSource },
		AssetIngestResult
	>;
	readonly "asset.resolve": Operation<
		{ readonly scope: AssetScope; readonly ref: AssetRef; readonly range?: AssetRange },
		AssetResolveResult
	>;
	readonly "workspace.trust.set": Operation<
		{
			readonly workspace: WorkspaceRef;
			readonly decision: TrustDecision;
			readonly scope: TrustScope;
		},
		WorkspaceTrustResult
	>;
	readonly "workspace.complete": Operation<WorkspaceCompleteInput, WorkspaceCompleteResult>;
	readonly "session.list": Operation<
		{
			readonly limit?: number;
			readonly cursor?: SessionPageCursor;
			readonly workspace?: WorkspaceRef;
			readonly scope?: SessionListScope;
		},
		SessionPage
	>;
	readonly "session.search": Operation<
		| {
				readonly query: string;
				readonly limit?: number;
				readonly cursor?: SessionPageCursor;
				readonly mode?: "flat";
				readonly familyRootSessionId?: SessionId;
		  }
		| {
				readonly query: string;
				readonly limit?: number;
				readonly cursor?: SessionPageCursor;
				readonly mode: "family";
		  },
		SessionPage | SessionFamilyPage
	>;
	/**
	 * Creates a Session that heads a family of its own. `id` is the Session's id, chosen by the
	 * client so it can open the route that names it before the host has seen the Session: a client
	 * connection is routed by the ids in its claims, never by frame. Absent, the host chooses; a
	 * client that routes by connection always sends one. An id already in use fails `conflict`.
	 */
	readonly "session.create": Operation<
		{
			readonly id?: SessionId;
			/** Randomly generated, never reused for another creation; retries retain placement. */
			readonly minted?: boolean;
			readonly workspace?: WorkspaceRef;
			readonly config: SessionConfig;
			/** Live runtime inputs, validated per extension; replace the whole map. Never persisted. Minor 8. */
			readonly extensionInputs?: Readonly<Record<string, JsonValue>>;
			/** An opaque role name for the App's host; an App that rejects it returns an error. */
			readonly role?: string;
		},
		SessionDescriptor | TrustRequiredResult
	>;
	/**
	 * Forks the Session at `entryId` (its latest committed entry by default) into a new Session
	 * that holds the history through it and heads a family of its own: it joins nothing of the
	 * source's family, so it runs beside the source and its owner, and leaves the source and its
	 * work as they are. Branches within a family are made by `session.navigate`.
	 */
	readonly "session.fork": Operation<
		{
			readonly sessionId: SessionId;
			readonly entryId?: string;
			readonly id?: SessionId;
			/** Same caller obligation as session.create: random id, no unrelated reuse. */
			readonly minted?: boolean;
		},
		SessionDescriptor
	>;
	/**
	 * The tree of the Session's family: its top-level Sessions, at most `SESSION_TREE_LIMIT`,
	 * always including `sessionId` and its nearest ancestors.
	 */
	readonly "session.tree": Operation<{ readonly sessionId: SessionId }, SessionTree>;
	readonly "session.navigate": Operation<SessionNavigateInput, SessionNavigateResult>;
	/**
	 * Sets the Session's name, or clears it when `name` is blank after collapsing whitespace. With
	 * `expected`, fails `conflict` unless the current name equals it (`null`: unnamed), so a
	 * slow namer does not overwrite a newer name.
	 */
	readonly "session.rename": Operation<
		{ readonly sessionId: SessionId; readonly name: string; readonly expected?: string | null },
		SessionDescriptor
	>;
	/**
	 * Usable model choices in the attached Session, supplied by the host. Minor 8; `roles`,
	 * `thinking` and `favorite` are minor 11.
	 */
	readonly "session.models": Operation<{ readonly attachmentId: string }, SessionModelsResult>;
	readonly "session.get": Operation<{ readonly sessionId: SessionId }, SessionDescriptor>;
	readonly "session.entries": Operation<
		{
			readonly sessionId: SessionId;
			readonly limit?: number;
			readonly cursor?: EntryPageCursor;
			/**
			 * The id of the entry the first page ends at, inclusive, in place of the newest entry; the
			 * `nextCursor` then continues toward older entries. Reads a known entry without paging
			 * to it. `invalid_request` with a `cursor` or an `attachmentId` whose preview bounds the
			 * history, `not_found` when the Session holds no such entry.
			 */
			readonly through?: EntryId;
			/**
			 * Only entries of these kinds. A page holds the newest of them, `nextCursor` is set while
			 * older ones remain, and no `total` is reported. `build_changed` selects the entries that
			 * record a build change.
			 */
			readonly kinds?: readonly SessionEntryKind[];
			/**
			 * The attachment reading this history. A preview attachment of a Session the host knows
			 * only as of an earlier entry (an agent a branch inherited) bounds the first page to that
			 * entry and reports no `total`; the bound is the host's, never the client's. Pages that
			 * follow a `cursor` continue the page it came from.
			 */
			readonly attachmentId?: string;
		},
		EntryPage
	>;
	readonly "session.attach": Operation<
		{
			readonly sessionId: SessionId;
			readonly capabilities?: readonly UiCapability[];
			readonly renderers: readonly string[];
			/** Requires operate; forbidden with preview. Omitted leaves the current inputs unchanged. Minor 8. */
			readonly extensionInputs?: Readonly<Record<string, JsonValue>>;
			/**
			 * Attach to show the Session inside a surface of `of`: allowed only when the Session is
			 * `of` or a descendant of it through durable parent anchors, or an agent `of` inherited from
			 * the Session it branched from (`forbidden` otherwise), and materialized passively, so
			 * attaching never starts model work. The attachment is read-only: operations that would
			 * change the Session or answer through it fail with `forbidden`. A preview of an inherited
			 * agent shows its history as `of` inherited it and delivers no live events.
			 */
			readonly preview?: { readonly of: SessionId };
			/**
			 * Receive each streamed text, reasoning and tool-input update after the part's first as an
			 * append event carrying only its new text. An App that does not offer the `stream-appends`
			 * capability ignores it and sends whole updates.
			 */
			readonly streamAppends?: boolean;
		},
		AttachmentSnapshot
	>;
	readonly "session.observe": Operation<
		{ readonly attachmentId: string; readonly cursor: EventCursor },
		SessionObserveResult
	>;
	readonly "session.detach": Operation<
		{ readonly attachmentId: string; readonly intent?: LeaveIntent },
		SessionDetachResult
	>;
	readonly "session.send": Operation<
		{
			readonly attachmentId: string;
			readonly message: ProtocolMessage;
			readonly skillReference?: SkillReference;
			readonly delivery?: "steer" | "queue";
			/**
			 * The sender's own name for this message, 1 to 128 characters, opaque to the host and
			 * visible to every client: pending input and its delivery carry it, and
			 * `session.withdrawQueued` takes it back by it. Use one nobody else would, such as a
			 * UUID. While the message is queued a second one with the id fails `conflict`; the id is
			 * free again once the first was delivered or withdrawn.
			 */
			readonly inputId?: string;
		},
		SessionSendResult | SessionSendAssetFailureResult
	>;
	/** Session work-control contracts are declared beside their results in `./session-control`. */
	readonly "session.withdrawQueued": SessionControlOperations["session.withdrawQueued"];
	readonly "session.updateConfig": Operation<
		{ readonly attachmentId: string; readonly patch: SessionConfigPatch },
		SessionUpdateConfigResult
	>;
	/** Applies a preset and role, a model or a thinking level as the host's commands do. Minor 11. */
	readonly "session.choose": Operation<
		{ readonly attachmentId: string; readonly choice: SessionChoice },
		SessionChooseResult
	>;
	readonly "session.abort": SessionControlOperations["session.abort"];
	readonly "session.stop": SessionControlOperations["session.stop"];
	readonly "session.skipPreparation": SessionControlOperations["session.skipPreparation"];
	readonly "session.killCall": Operation<
		{ readonly attachmentId: string; readonly callId: string },
		SessionKillCallResult
	>;
	readonly "session.readOutput": Operation<SessionReadOutputInput, SessionReadOutputResult>;
	readonly "session.shell": Operation<
		{ readonly attachmentId: string; readonly command: string; readonly context: boolean },
		SessionShellResult
	>;
	readonly "session.stopShell": Operation<
		{ readonly attachmentId: string },
		SessionStopShellResult
	>;
	readonly "completion.complete": Operation<
		{
			readonly attachmentId: string;
			/** One punctuation or symbol character other than `/` and `@` (`isCompletionTrigger`). */
			readonly trigger: string;
			/** The token text after the trigger, at most `COMPLETION_LIMITS.query` characters. */
			readonly query: string;
		},
		CompletionResult
	>;
	readonly "completion.cancel": Operation<
		{ readonly attachmentId: string },
		CompletionCancelResult
	>;
	readonly "ui.respond": Operation<
		{ readonly attachmentId: string; readonly requestId: string; readonly value: JsonValue },
		UiRespondResult
	>;
	readonly "ui.action": Operation<
		{
			readonly attachmentId: string;
			readonly requestId: string;
			readonly ext: string;
			/** The surface the action was published on, with the `instance` the client displays. */
			readonly key: string;
			readonly instance: string;
			/** The published action's opaque `invoke.name`. */
			readonly name: string;
			/** The published `invoke.params`, or `{}` when the action published none. */
			readonly params: JsonValue;
			/** What the user entered (a form submission, a prompt); never part of `params`. */
			readonly input?: JsonValue;
			/** The displayed revision of the target surface, not of the extension. */
			readonly revision: number;
		},
		UiActionResult
	>;
	readonly "ui.overlay": Operation<
		{
			readonly attachmentId: string;
			readonly ext: string;
			readonly key: string;
			readonly transition: UiOverlayTransition;
			/** The `instance` of the surface state the transition refers to. */
			readonly instance?: string;
		},
		UiOverlayResult
	>;
}

export type OperationInput<TOperation extends OperationName> = OperationMap[TOperation]["input"];
export type OperationResult<TOperation extends OperationName> = OperationMap[TOperation]["result"];

/**
 * One request, a union over `TOperation`. It indexes a mapped type over `TOperation` rather than
 * distributing a conditional type, so for a generic `TOperation` it resolves to the single
 * request `{ id, op: TOperation, input: OperationInput<TOperation> }`: a caller builds it from a
 * generic `op` and `input` without a cast, and a handler table indexed by `request.op` (see
 * {@link ProtocolHandlers}) takes `request` and returns that operation's response.
 */
export type ProtocolRequest<
	TOperation extends OperationName = OperationName,
	TId extends string = string,
> = {
	readonly [TOp in TOperation]: {
		readonly id: TId;
		readonly op: TOp;
		readonly input: OperationInput<TOp>;
	};
}[TOperation];

export interface ProtocolSuccess<TOperation extends OperationName, TId extends string = string> {
	readonly id: TId;
	readonly result: OperationResult<TOperation>;
	readonly error?: never;
}

export interface ProtocolFailure<TId extends string = string> {
	readonly id: TId;
	readonly error: ProtocolError;
	readonly result?: never;
}

/** The response to a {@link ProtocolRequest}, correlated with its operation the same way. */
export type ProtocolResponse<
	TOperation extends OperationName = OperationName,
	TId extends string = string,
> = {
	readonly [TOp in TOperation]: ProtocolSuccess<TOp, TId> | ProtocolFailure<TId>;
}[TOperation];

/**
 * A handler for each operation in `TOperation`, keyed by name. Dispatch indexes the table with
 * `request.op`, so `handlers[request.op](request)` type-checks for a generic operation and
 * answers with that operation's response.
 */
export type ProtocolHandlers<TOperation extends OperationName = FiniteOperationName> = {
	readonly [TOp in TOperation]: <TId extends string>(
		request: ProtocolRequest<TOp, TId>,
	) => Promise<ProtocolResponse<TOp, TId>>;
};
