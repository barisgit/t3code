import type { FramedConnection } from "../connection/transport";
import type { ClientRoute } from "./contracts";

/**
 * The transports a client speaks on at the moment, one per route. A client opens a new one when
 * the host loses the worker behind a route and abandons the first, so a forced close of the first
 * would reach nothing.
 */
export class CurrentTransport {
	readonly #current = new Map<string, FramedConnection>();
	#closed = false;

	constructor(home: FramedConnection) {
		this.#current.set(routeKey({ type: "home" }), home);
	}

	/**
	 * `open` wrapped to remember the transport it returns, for `ClientOptions.open`; one opened
	 * after a close is closed at once.
	 */
	follow(
		open: (route: ClientRoute) => Promise<FramedConnection>,
	): (route: ClientRoute) => Promise<FramedConnection> {
		return async (route) => {
			const next = await open(route);
			this.#current.set(routeKey(route), next);
			if (this.#closed) await next.close();
			return next;
		};
	}

	/** Ends every transport in use, without a protocol exchange. */
	async close(): Promise<void> {
		this.#closed = true;
		await Promise.all([...this.#current.values()].map((connection) => connection.close()));
	}
}

function routeKey(route: ClientRoute): string {
	return route.type === "home" ? "home" : `session:${route.sessionId}`;
}
