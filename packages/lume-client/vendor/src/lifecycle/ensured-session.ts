import { createUuidV7 as createSessionId, type OperationMap } from "@repo/protocol";
import {
	type Connection,
	ConnectionRestartedError,
	PeerOutdatedError,
} from "../connection/connection";
import type { RouteLease } from "./routes";

type EnsureInput = OperationMap["app.ensureSession"]["input"];
type EnsureResult = OperationMap["app.ensureSession"]["result"];

/**
 * The route `app.ensureSession` runs on: the Session it names and the family root the route is keyed
 * by. `restore` marks a route opened for a Session the launch already selected, which the host must
 * not select again.
 */
interface EnsureRoute {
	readonly id: string;
	readonly root: string;
	readonly restore: boolean;
	readonly route: Promise<RouteLease>;
}

/**
 * The launch's Session as a client with routes asks the host for it. The Session a launch creates
 * gets an id the client chooses, so the creation runs on that id's route; once the result is
 * ready, every later call and every launch check goes to that Session's route and names it as one
 * to restore, because readiness and what the launch found when it opened the Session belong to a
 * connection, and a route's connection may be new (replaced after a lost worker, or closed idle and
 * opened again): a launch that takes the latest Session must not take another one there.
 */
export class EnsuredSession {
	readonly #acquire: (sessionId: string, familyRootSessionId: string) => Promise<RouteLease>;
	/** The route the first calls run on, held until a Session is attached on it or the client closes. */
	#route: EnsureRoute | undefined;
	#ready: Extract<EnsureResult, { status: "ready" }> | undefined;

	constructor(acquire: (sessionId: string, familyRootSessionId: string) => Promise<RouteLease>) {
		this.#acquire = acquire;
	}

	/**
	 * Ensure the launch's Session; ready results are cached by the App, which still checks the input
	 * on every call. The first call picks the id and later calls reuse it until the result is ready.
	 * When the launch selects an existing Session instead, the client asks again on that Session's
	 * own route, because a launch's effects on its Session (the launch model, its checks) belong to
	 * the connection that opens it.
	 */
	async ensure(input: EnsureInput, written?: PromiseWithResolvers<void>): Promise<EnsureResult> {
		if (this.#ready !== undefined) {
			const { sessionId, familyRootSessionId } = this.#ready;
			return this.#onReadyRoute(sessionId, familyRootSessionId, (connection) =>
				ensureAgain(connection, sessionId, input, written),
			);
		}

		let ensure = this.#route ?? this.#start(input.id ?? createSessionId());
		let result = await this.#ensureOn(ensure, input, written);
		if (result.status === "ready" && result.sessionId !== ensure.id) {
			this.release();
			ensure = this.#start(result.sessionId, result.familyRootSessionId, true);
			result = await this.#ensureOn(ensure, input, written);
		}
		if (result.status === "ready") this.#ready = result;
		return result;
	}

	/**
	 * Runs the launch check where the ensured Session's route is, after naming the Session on that
	 * connection again: a route opened anew has declared its launch but not yet opened the Session,
	 * and would find nothing to refuse. Undefined until a Session is ensured.
	 */
	check(): Promise<OperationMap["app.checkLaunch"]["result"]> | undefined {
		const ready = this.#ready;
		if (ready === undefined) return undefined;
		return this.#onReadyRoute(ready.sessionId, ready.familyRootSessionId, async (connection) => {
			await ensureAgain(connection, ready.sessionId, {});
			return connection.request("app.checkLaunch", {});
		});
	}

	/** Whether the route held for the first calls is the one of the family rooted at `root`. */
	holds(root: string): boolean {
		return this.#route?.root === root;
	}

	/** Lets go of the held route, once its Session is attached elsewhere or on it. */
	release(): void {
		const held = this.#route;
		this.#route = undefined;
		held?.route.then((route) => route.release()).catch(() => undefined);
	}

	async #onReadyRoute<T>(
		sessionId: string,
		familyRootSessionId: string,
		run: (connection: Connection) => Promise<T>,
	): Promise<T> {
		const lease = await this.#acquire(sessionId, familyRootSessionId);
		try {
			return await run(lease.connection);
		} finally {
			lease.release();
		}
	}

	/**
	 * The ensure on the route's connection, asked again when the host replaced the connection's link
	 * meanwhile (a lost worker, or the Session moved to a worker of another build): ensuring is
	 * idempotent per id, and the connection holds the new request until its handshake is done. A host
	 * that keeps losing the route ends the connection, which fails the ensure for good.
	 */
	async #ensureOn(
		ensure: EnsureRoute,
		input: EnsureInput,
		written?: PromiseWithResolvers<void>,
	): Promise<EnsureResult> {
		const route = await ensure.route;
		const { id, restore } = ensure;
		for (;;) {
			try {
				if (restore) return await ensureAgain(route.connection, id, input, written);
				return await route.connection.request("app.ensureSession", { ...input, id }, written);
			} catch (error) {
				if (!(error instanceof ConnectionRestartedError)) throw error;
			}
		}
	}

	/** Holds the route of Session `id` in the family of `root`. */
	#start(id: string, root = id, restore = false): EnsureRoute {
		const route = this.#acquire(id, root);
		const ensure: EnsureRoute = { id, root, restore, route };
		this.#route = ensure;
		// A route that failed to open is tried again by the next call.
		route.catch(() => {
			if (this.#route === ensure) this.#route = undefined;
		});
		return ensure;
	}
}

/**
 * Asks `connection` for the Session `sessionId` it already ensured, naming it as one to restore.
 * A worker of an older build ignores `restore` and resolves the launch as if for the first time,
 * which may select another Session; there the flag is left out, and a ready answer for any other
 * Session is refused, since the callers go on to attach and check that Session. The worker is the
 * one behind the link that carries the request, which a replacement may have changed since the
 * caller last heard from the route.
 */
function ensureAgain(
	connection: Connection,
	sessionId: string,
	input: EnsureInput,
	written?: PromiseWithResolvers<void>,
): Promise<EnsureResult> {
	return connection.requestNegotiated(
		"app.ensureSession",
		(peer) => {
			const restore = peer.supports("ensureRestore");
			return {
				input: { ...input, id: sessionId, ...(restore ? { restore } : {}) },
				accept: (result) => {
					if (!restore && result.status === "ready" && result.sessionId !== sessionId)
						throw new PeerOutdatedError("ensureRestore", peer.minor);
				},
			};
		},
		written,
	);
}
