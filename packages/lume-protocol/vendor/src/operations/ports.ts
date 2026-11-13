import type { AppEventEnvelope, AppObserveResult } from "../catalogs/app-events";
import type { CommandCatalogDelta, CommandObserveResult } from "../catalogs/commands";
import type { SessionEventEnvelope } from "../session/events";
import type { ConnectionPeer } from "../wire/peer";
import type {
	FiniteOperationName,
	ProtocolFailure,
	ProtocolRequest,
	ProtocolResponse,
} from "./protocol";
import type { SessionObserveResult } from "./results";

/**
 * An attachment-scoped replay-then-live stream. Events end before completion
 * resolves. Detach and eviction resolve normally; an invalid replay point
 * resolves with reset_required. A stale attachment fails before a stream opens.
 */
export interface ProtocolObservation extends AsyncIterable<SessionEventEnvelope> {
	readonly completion: Promise<SessionObserveResult>;
}

/**
 * An app-scoped catalog replay-then-live stream. Events end before completion
 * resolves. Unsubscribe and connection teardown resolve as `unsubscribed`,
 * App disposal resolves as `closed`, and an invalid replay point resolves
 * with `reset_required`. A stale subscription fails before a stream opens.
 */
export interface AppObservation extends AsyncIterable<AppEventEnvelope> {
	readonly completion: Promise<AppObserveResult>;
}

export interface CommandObservation extends AsyncIterable<CommandCatalogDelta> {
	readonly completion: Promise<CommandObserveResult>;
}

export interface SessionObserveSuccess<TId extends string = string> {
	readonly id: TId;
	readonly stream: ProtocolObservation;
	readonly error?: never;
}

type SessionObserveFailure<TId extends string> = ProtocolFailure<TId> & {
	readonly stream?: never;
};

export type SessionObserveResponse<TId extends string = string> =
	| SessionObserveSuccess<TId>
	| SessionObserveFailure<TId>;

export interface AppObserveSuccess<TId extends string = string> {
	readonly id: TId;
	readonly stream: AppObservation;
	readonly error?: never;
}

type AppObserveFailure<TId extends string> = ProtocolFailure<TId> & {
	readonly stream?: never;
};

export type AppObserveResponse<TId extends string = string> =
	| AppObserveSuccess<TId>
	| AppObserveFailure<TId>;

export interface CommandObserveSuccess<TId extends string = string> {
	readonly id: TId;
	readonly stream: CommandObservation;
	readonly error?: never;
}

type CommandObserveFailure<TId extends string> = ProtocolFailure<TId> & {
	readonly stream?: never;
};

export type CommandObserveResponse<TId extends string = string> =
	| CommandObserveSuccess<TId>
	| CommandObserveFailure<TId>;

/**
 * One transport connection's view of a port. Launch operations address the launch this connection
 * declared; `close` drops it, and nothing else of the connection survives. Its `connect` opens a
 * further connection that joins that launch with attachments of its own, so each client wrapping
 * one declared port is a connection (`app.leave` and a connection end touch its attachments only).
 * A wrapper that must see every request of its clients drops `connect`, or they pass it by.
 */
export interface ConnectedPort extends AppProtocolPort {
	close(): void;
}

export interface AppProtocolPort {
	/**
	 * Opens a view for one transport connection. A port without it serves every caller as one
	 * shared connection; a server calls it once per connection and closes the view when the
	 * connection ends. `peer` is who the connection is and what it may do; a connection opened
	 * without one is local and unrestricted.
	 */
	connect?(peer?: ConnectionPeer): ConnectedPort;
	request<TOperation extends FiniteOperationName, TId extends string>(
		request: ProtocolRequest<TOperation, TId>,
	): Promise<ProtocolResponse<TOperation, TId>>;
	observe<TId extends string>(
		request: ProtocolRequest<"session.observe", TId>,
	): Promise<SessionObserveResponse<TId>>;
	observeApp<TId extends string>(
		request: ProtocolRequest<"app.observe", TId>,
	): Promise<AppObserveResponse<TId>>;
	observeCommands<TId extends string>(
		request: ProtocolRequest<"command.observe", TId>,
	): Promise<CommandObserveResponse<TId>>;
}
