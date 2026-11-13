import { type AppEventEnvelope, normalizeAppEvent } from "@repo/protocol";
import { Connection, ConnectionRestartedError, type Handshake } from "../connection/connection";
import type { FramedConnection } from "../connection/transport";
import type { AppUpdates } from "./app-updates";
import type { ClientRoute } from "./contracts";

/** A hold on a route's connection, which stays open until every hold on it is released. */
export interface RouteLease {
	readonly connection: Connection;
	/** Idempotent. The last release closes a Session route's connection. */
	release(): void;
	/** Another hold on the same connection, for work that must outlive this lease's owner. */
	hold(): RouteLease;
}

/** What {@link SessionRoutes} needs of the client that owns it. */
export interface SessionRoutesOptions {
	readonly open: (route: ClientRoute) => Promise<FramedConnection>;
	/** Hello and launch, repeated on every connection the routes open and on each replacement of it. */
	readonly declare: (handshake: Handshake) => Promise<void>;
	/** Receives the notices that name a Session, which only the connection that opened it carries. */
	readonly updates: AppUpdates;
	/** Runs when a route's connection is being replaced after the host closed it. */
	readonly onRestart: () => void;
}

interface RouteEntry {
	readonly connection: Promise<Connection>;
	leases: number;
}

/**
 * The Session route connections of one client, one per Session family, opened on demand and
 * closed once nothing holds them. A restart of one route's connection replaces only that
 * connection (see `Connection`); the others never notice.
 */
export class SessionRoutes {
	readonly #options: SessionRoutesOptions;
	readonly #entries = new Map<string, RouteEntry>();
	#closed = false;

	constructor(options: SessionRoutesOptions) {
		this.#options = options;
	}

	/** Holds the connection of the family rooted at `familyRootSessionId`, opening it when none is. */
	async acquire(sessionId: string, familyRootSessionId: string): Promise<RouteLease> {
		if (this.#closed) throw new Error("client is closed");
		let entry = this.#entries.get(familyRootSessionId);
		if (entry === undefined) {
			const created: RouteEntry = {
				connection: this.#connect({ type: "session", sessionId, familyRootSessionId }),
				leases: 0,
			};
			created.connection.catch(() => this.#evict(familyRootSessionId, created));
			this.#entries.set(familyRootSessionId, created);
			entry = created;
		}
		const held = entry;
		held.leases += 1;
		try {
			return this.#lease(familyRootSessionId, held, await held.connection);
		} catch (error) {
			this.#release(familyRootSessionId, held);
			throw error;
		}
	}

	/** The connections open now, for what must reach every one of them. */
	async connections(): Promise<Connection[]> {
		const open = await Promise.allSettled([...this.#entries.values()].map((e) => e.connection));
		return open.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
	}

	/** Closes every route's connection; later `acquire` calls fail. */
	async close(): Promise<void> {
		this.#closed = true;
		const entries = [...this.#entries.values()];
		this.#entries.clear();
		await Promise.all(entries.map((entry) => closeEntry(entry)));
	}

	async #connect(route: Extract<ClientRoute, { type: "session" }>): Promise<Connection> {
		const { open, declare, updates, onRestart } = this.#options;
		const connection = new Connection(await open(route), {
			open: () => open(route),
			restore: declare,
		});
		try {
			await declare({
				hello: (options) => connection.hello(options),
				request: (op, input) => connection.request(op, input),
			});
		} catch (error) {
			await connection.close().catch(() => undefined);
			throw error;
		}
		updates.claimRoute(route.familyRootSessionId, connection);
		connection.onRestart(onRestart);
		connection.onClose(() => this.#evictConnection(route.familyRootSessionId, connection));
		forwardSessionNotices(connection, route.familyRootSessionId, updates).catch(() => undefined);
		return connection;
	}

	/** The lease for a hold already counted on `entry`. */
	#lease(familyRootSessionId: string, entry: RouteEntry, connection: Connection): RouteLease {
		let released = false;
		return {
			connection,
			release: () => {
				if (released) return;
				released = true;
				this.#release(familyRootSessionId, entry);
			},
			hold: () => {
				entry.leases += 1;
				return this.#lease(familyRootSessionId, entry, connection);
			},
		};
	}

	#release(familyRootSessionId: string, entry: RouteEntry): void {
		entry.leases -= 1;
		if (entry.leases === 0) this.#retire(familyRootSessionId, entry);
	}

	#evict(familyRootSessionId: string, entry: RouteEntry): void {
		if (this.#entries.get(familyRootSessionId) === entry) this.#entries.delete(familyRootSessionId);
	}

	#evictConnection(familyRootSessionId: string, connection: Connection): void {
		const entry = this.#entries.get(familyRootSessionId);
		if (entry === undefined) return;
		entry.connection
			.then((current) => {
				if (current === connection) this.#evict(familyRootSessionId, entry);
			})
			.catch(() => undefined);
	}

	#retire(familyRootSessionId: string, entry: RouteEntry): void {
		this.#evict(familyRootSessionId, entry);
		closeEntry(entry).catch(() => undefined);
	}
}

async function closeEntry(entry: RouteEntry): Promise<void> {
	const connection = await entry.connection.catch(() => undefined);
	await connection?.close().catch(() => undefined);
}

/**
 * Applies to `updates` the notices of `connection`'s launch that name a Session, and the changes it
 * makes to the client-wide app state. A Session's notices reach the launch that opened it, which is
 * the one on this route; notices that name no Session reach every launch and arrive on the home
 * connection. A command run on the route saves through its launch, which is the only one to learn
 * of the change. It also records the route's own state for `AppUpdates.route`. Resubscribes after
 * a restart and ends with the connection, which drops that state.
 */
async function forwardSessionNotices(
	connection: Connection,
	familyRoot: string,
	updates: AppUpdates,
): Promise<void> {
	try {
		for (;;) {
			try {
				const result = await followAppState(connection, familyRoot, updates);
				if (result.type !== "reset_required" || connection.closed) return;
			} catch (error) {
				// A restart that interrupted the subscription is repaired by the connection; ask again.
				if (!(error instanceof ConnectionRestartedError)) throw error;
			}
		}
	} catch {
		// The connection ended; its attachments report that themselves.
	} finally {
		updates.dropRoute(familyRoot, connection);
	}
}

/** One subscription of `connection`'s app stream, until it ends; returns how it ended. */
async function followAppState(
	connection: Connection,
	familyRoot: string,
	updates: AppUpdates,
): Promise<{ type: string }> {
	const snapshot = await connection.request("app.subscribe", { limit: 1, includeHistory: false });
	const stream = await connection.observeApp({
		subscriptionId: snapshot.subscriptionId,
		cursor: snapshot.cursor,
	});
	let published = snapshot.state;
	updates.setRoute(familyRoot, connection, published, published);
	for await (const raw of stream) {
		const event = normalizeAppEvent((raw as AppEventEnvelope<{ type: string }>).event);
		if (event.type === "notice" && event.sessionId !== undefined) updates.apply(event);
		if (event.type === "app_state_updated") {
			updates.setRoute(familyRoot, connection, published, event.state);
			published = event.state;
		}
	}
	return (await stream.completion) as { type: string };
}
