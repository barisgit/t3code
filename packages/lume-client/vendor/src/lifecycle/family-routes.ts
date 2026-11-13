import type { OperationAddress, OperationMap } from "@repo/protocol";
import type { Connection } from "../connection/connection";
import type { RouteLease, SessionRoutes } from "./routes";

/** Operations whose result names the Session's family root, which the client keeps as its route. */
const FAMILY_ROOT_RESULTS: ReadonlySet<string> = new Set([
	"session.get",
	"session.create",
	"session.fork",
]);

/** A lease on a connection someone else holds: releasing it changes nothing. */
function borrowed(connection: Connection): RouteLease {
	const lease: RouteLease = { connection, release: () => undefined, hold: () => lease };
	return lease;
}

/** What family routing needs from its client. */
export type FamilyRoutesDependencies = {
	readonly home: Connection;
	/** Absent when every operation uses the home connection. */
	readonly routes: SessionRoutes | undefined;
	/** The family root the client's Session catalog lists for `sessionId`, if any. */
	readonly catalogRoot: (sessionId: string) => string | undefined;
	/** Asks home which family `sessionId` is in. */
	readonly askRoot: (sessionId: string) => Promise<string>;
};

/**
 * Resolves which connection a Session's operations go on. A Session's route is its family root,
 * learned from results that name it, the catalog, or home; with routes each family holds a
 * connection of its own, and without them every lease borrows the home connection.
 */
export class FamilyRoutes {
	/** The family root of every Session this client has been told of, which is its route. */
	readonly #roots = new Map<string, string>();
	readonly #deps: FamilyRoutesDependencies;

	constructor(deps: FamilyRoutesDependencies) {
		this.#deps = deps;
	}

	/** The family root this client has been told of or its catalog lists for `sessionId`, without asking anyone. */
	knownRoot(sessionId: string): string | undefined {
		return this.#roots.get(sessionId) ?? this.#deps.catalogRoot(sessionId);
	}

	/**
	 * The route of a Session-addressed `op`, undefined for the home connection. A Session whose
	 * family is unknown is asked about on home, which answers for any Session and says which family
	 * it is in; `session.get` itself is that question, so it goes home.
	 */
	forAddress(
		op: string,
		address: Extract<OperationAddress, { kind: "created" | "session" }>,
	): Promise<RouteLease> | undefined {
		// A created or forked Session heads a family of its own, so its id is its route.
		if (address.kind === "created") return this.acquire(address.id, address.id);
		const root = this.knownRoot(address.sessionId);
		if (root === undefined) return op === "session.get" ? undefined : this.lease(address.sessionId);
		return this.acquire(address.sessionId, root);
	}

	/** Holds the connection of a Session whose family root may not be known yet. */
	async lease(sessionId: string, hint?: string): Promise<RouteLease> {
		// With one connection the family is no route, so it is not looked up.
		if (this.#deps.routes === undefined) return borrowed(this.#deps.home);
		return this.acquire(sessionId, await this.#rootOf(sessionId, hint));
	}

	/** Holds the connection of `sessionId`'s family; without routes that is the home connection. */
	async acquire(sessionId: string, familyRootSessionId: string): Promise<RouteLease> {
		this.#roots.set(sessionId, familyRootSessionId);
		if (this.#deps.routes === undefined) return borrowed(this.#deps.home);
		return this.#deps.routes.acquire(sessionId, familyRootSessionId);
	}

	/** Remembers the family root an `op` result names, so the Session's next operation knows its route. */
	learn<TResult>(op: string, sent: Promise<TResult>): Promise<TResult> {
		if (!FAMILY_ROOT_RESULTS.has(op)) return sent;
		return sent.then((result) => {
			const { sessionId, familyRootSessionId } = result as OperationMap["session.get"]["result"];
			this.#roots.set(sessionId, familyRootSessionId);
			return result;
		});
	}

	/** The family root of `sessionId`: the hint, learned, in the catalog, or asked of home. */
	async #rootOf(sessionId: string, hint?: string): Promise<string> {
		const known = hint ?? this.#roots.get(sessionId) ?? this.#deps.catalogRoot(sessionId);
		return known ?? this.#deps.askRoot(sessionId);
	}
}
