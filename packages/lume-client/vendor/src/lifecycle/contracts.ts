import type {
	AssetFailure,
	AssetMetadata,
	JsonValue,
	ObservedSessionEvent,
	OperationMap,
	ProtocolError,
	SessionEventEnvelope,
} from "@repo/protocol";
import type { CatalogState } from "../catalogs/sessions";
import type { FramedConnection } from "../connection/transport";
import type { ChangedDomain, SessionViewState } from "../state/contracts";

/** Initial ensure progress: `sent` is written to the connection, not answered by the host. */
export interface SessionPreparation {
	readonly sent: Promise<void>;
	readonly done: Promise<OperationMap["app.ensureSession"]["result"]>;
}

/**
 * Observational callbacks for every attachment a Client owns. They run after the event is applied
 * to the attachment's state; a throwing hook never disturbs event application.
 */
export interface ClientHooks {
	readonly onSessionEvent?: (sessionId: string, envelope: SessionEventEnvelope) => void;
	readonly onTurnStart?: (sessionId: string, model: string) => void;
	readonly onTurnEnd?: (
		sessionId: string,
		event: Extract<ObservedSessionEvent, { type: "turn_end" }>,
	) => void;
	readonly onStepStart?: (sessionId: string, stepIndex: number) => void;
	readonly onStepEnd?: (
		sessionId: string,
		event: Extract<ObservedSessionEvent, { type: "step_end" }>,
	) => void;
	readonly onToolStart?: (
		sessionId: string,
		event: Extract<ObservedSessionEvent, { type: "tool_start" }>,
	) => void;
	readonly onToolEnd?: (
		sessionId: string,
		event: Extract<ObservedSessionEvent, { type: "tool_end" }>,
	) => void;
	readonly onEntryCommitted?: (
		sessionId: string,
		event: Extract<ObservedSessionEvent, { type: "entries_committed" }>,
	) => void;
	readonly onSessionStart?: (sessionId: string) => void;
	readonly onSessionShutdown?: (sessionId: string) => void;
}

/** The time source behind re-attach backoff; tests inject one that never really waits. */
export interface ClientClock {
	/** Resolves after `ms`, or as soon as `signal` aborts, whichever comes first. */
	sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface ClientOptions {
	readonly capabilities?: readonly string[];
	readonly client?: { readonly name: string; readonly version: string };
	readonly hooks?: ClientHooks;
	/** Bounded page size for catalog snapshots, and for Session history unless `historyPageLimit` is set. */
	readonly pageLimit?: number;
	/** Page size for Session history: the attach tail, older pages, and recovery reloads. */
	readonly historyPageLimit?: number;
	/** Flat remains the compatibility default. */
	readonly catalogView?: "flat" | "family";
	/** Connect app state and live observation first; fetch initial history with loadCatalogPage. */
	readonly deferCatalogHistory?: boolean;
	/** Waits between re-attach attempts after `reset_required`; defaults to real timers. */
	readonly clock?: ClientClock;
	/**
	 * The host-defined document that declares this connection's launch, sent right after hello and
	 * before the catalog subscription so the snapshot already reflects the launch. The answer is
	 * `Client.launched`; a refused launch leaves the client without a catalog, to be closed.
	 */
	readonly launch?: JsonValue;
	/**
	 * Opens a connection to the host for `route`. With it the client keeps one connection per route:
	 * `home` carries everything no Session names, and each Session family it attaches gets a
	 * connection of its own, opened when the first attachment or request needs it and closed once it
	 * holds neither, and no `ensureSession` still waiting for its attach. Hello and launch are repeated on every connection, and `app.leave` goes to
	 * all of them. The `link` given to `Client.connect` is the `home` connection.
	 *
	 * The host closes a route's connection with `WORKER_LOST_CLOSE` when it lost the worker serving
	 * it and with `SESSION_MOVED_CLOSE` when it moved the Session. The client then calls `open`
	 * again for that route only, repeats hello and launch on the new connection, and every
	 * attachment, catalog and command subscription on it recovers as after `reset_required`; other
	 * routes are untouched. A request in flight fails with `ConnectionRestartedError`, and a
	 * `session.send` among them with its subclass `SendInterruptedError`: it may have been
	 * delivered. A rejection, or a refused launch, ends the `home` connection like a lost
	 * connection, with the error's message as the reason, and a Session route's attachments with
	 * it. Without this option every operation uses the one connection, and a closed worker ends the
	 * client.
	 */
	readonly open?: (route: ClientRoute) => Promise<FramedConnection>;
}

/**
 * What a connection is for: `home` for everything no Session names, or the Session family it
 * serves, named by its first Session and the family's root.
 */
export type ClientRoute =
	| { readonly type: "home" }
	| {
			readonly type: "session";
			readonly sessionId: string;
			readonly familyRootSessionId: string;
	  };

export type CatalogListener = (state: CatalogState) => void;
/**
 * Receives the state after a change, the domains that changed, and the observed event that changed
 * them, when an event did. The event carries what the state does not keep, such as the input a
 * `queue_cleared` returned.
 */
export type SessionListener = (
	state: SessionViewState,
	changed: readonly ChangedDomain[],
	event?: ObservedSessionEvent,
) => void;

/** The fields of `session.send` a client sends as given; its assets are staged first. */
type SendFields = Pick<
	OperationMap["session.send"]["input"],
	"message" | "delivery" | "skillReference" | "inputId"
>;

export interface SessionAssetSendInput extends SendFields {
	readonly assets: readonly OperationMap["asset.ingest"]["input"]["source"][];
}

/**
 * Asset sends fail as data. `orphans` lists the assets already ingested for this send, which the
 * failed message never referenced.
 */
export type SessionAssetSendResult =
	| { readonly ok: true; readonly assets: readonly AssetMetadata[] }
	| {
			readonly ok: false;
			readonly stage: "ingest";
			readonly sourceIndex: number;
			readonly error: AssetFailure;
			readonly orphans: readonly AssetMetadata[];
	  }
	| {
			readonly ok: false;
			readonly stage: "send";
			readonly error: AssetFailure | ProtocolError;
			readonly orphans: readonly AssetMetadata[];
	  };

/**
 * What one settled send observed: every event from dispatch to its settlement (Session idle, or the
 * end of a request's own work, see `OwnWork`), and the last turn end.
 */
export interface SessionIdleSettlement {
	readonly eventCount: number;
	readonly turnEnd?: Extract<ObservedSessionEvent, { type: "turn_end" }>;
	/** The host's reason for the failure that ended the turn, when it reported one. */
	readonly failureDetail?: string;
}

export interface SessionSendAndWaitInput extends SendFields {
	readonly assets?: readonly OperationMap["asset.ingest"]["input"]["source"][];
}

export interface SessionSendAndWaitOptions {
	readonly onEvent?: (envelope: SessionEventEnvelope) => void;
}

export type SessionSendAndWaitResult =
	| {
			readonly ok: true;
			readonly assets: readonly AssetMetadata[];
			readonly settlement: SessionIdleSettlement;
	  }
	| Exclude<SessionAssetSendResult, { readonly ok: true }>;
