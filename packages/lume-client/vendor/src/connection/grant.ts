import {
	type ConnectionPeer,
	type ProtocolError,
	type ProtocolValue,
	requiredScope,
	SCOPES,
	type Scope,
} from "@repo/protocol";
import type { ClientFrame, ServerFrame } from "./frames";

/** The web build id a hello must match: `pending` until it did, `refused` once it did not. */
type HelloGate = "pending" | "accepted" | "refused";

/**
 * What one served connection may do, fixed by the peer it was admitted with. A connection served
 * without a peer is local and unrestricted. The dispatcher asks {@link refusal} before anything
 * else, so a refused request reaches neither the connection's resource scope nor the port.
 *
 * A peer that carries a `build` also gates its hello: every operation except `app.ping` waits for
 * an `app.hello` whose `client.version` equals the build the host serves now, so a page loaded
 * before an upgrade is told to reload instead of speaking a contract it may misread.
 */
export class ConnectionGrant {
	readonly #peer: ConnectionPeer | undefined;
	#gate: HelloGate = "pending";

	constructor(peer: ConnectionPeer | undefined) {
		this.#peer = peer;
	}

	/** The error that answers `frame`, or `undefined` when it may be served. */
	refusal(frame: ClientFrame): ProtocolError | undefined {
		return this.#gateRefusal(frame) ?? this.#scopeRefusal(frame.op);
	}

	/**
	 * `reply` for `frame`'s answer: a hello the port answered with a result moves the gate to
	 * accepted. A failed hello keeps it pending, so the client may try again.
	 */
	watching(frame: ClientFrame, reply: (frame: ServerFrame) => void): (frame: ServerFrame) => void {
		if (frame.op !== "app.hello" || this.#gate !== "pending") return reply;
		return (answer) => {
			if (answer.t === "res" && this.#gate === "pending") this.#gate = "accepted";
			reply(answer);
		};
	}

	#gateRefusal(frame: ClientFrame): ProtocolError | undefined {
		const build = this.#peer?.build;
		if (build === undefined || frame.op === "app.ping") return undefined;
		if (this.#gate === "refused") return outdated();

		if (frame.op === "app.hello") {
			if (versionOf(frame.input) === build) return undefined;
			this.#gate = "refused";
			return outdated();
		}
		if (this.#gate === "pending") {
			return {
				code: "forbidden",
				message: "send app.hello first",
				details: detail({ reason: "hello_required" }),
			};
		}
		return undefined;
	}

	#scopeRefusal(op: string): ProtocolError | undefined {
		const peer = this.#peer;
		if (peer === undefined) return undefined;

		const required = requiredScope(op);
		if (required === "none") return undefined;
		if (required === undefined) {
			// Only a peer that may do everything may name an operation the protocol does not define.
			return holdsAll(peer.scopes)
				? undefined
				: { code: "forbidden", message: `operation ${op} is not available to this connection` };
		}
		return peer.scopes.includes(required)
			? undefined
			: {
					code: "forbidden",
					message: `operation ${op} requires the ${required} scope`,
					details: detail({ requiredScope: required }),
				};
	}
}

/** Error details travel as a tagged JSON value. */
function detail(value: Record<string, string>): ProtocolValue {
	return { type: "json", value };
}

function outdated(): ProtocolError {
	return {
		code: "client_outdated",
		message: "this client was built for another version of the host; reload it",
	};
}

function versionOf(input: unknown): unknown {
	if (typeof input !== "object" || input === null) return undefined;
	const { client } = input as { client?: unknown };
	if (typeof client !== "object" || client === null) return undefined;
	return (client as { version?: unknown }).version;
}

function holdsAll(scopes: readonly Scope[]): boolean {
	return SCOPES.every((scope) => scopes.includes(scope));
}
