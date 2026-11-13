import { SCOPES, type Scope } from "../operations/scopes";

/**
 * Who a transport connection is and what it may do. The supervisor builds one for every
 * connection and no frame can change it; the serving side enforces `scopes` before an operation
 * reaches its handler.
 */
export interface ConnectionPeer {
	/** Assigned by the supervisor. */
	readonly connectionId: string;
	/** A paired client; absent on the Unix endpoint. */
	readonly clientId?: string;
	/** Every scope on the Unix endpoint. */
	readonly scopes: readonly Scope[];
	/** The web build id served now; present on web connections. */
	readonly build?: string;
}

/** The upgrade request header that carries the peer from the supervisor to the worker. */
export const PEER_HEADER = "x-peer";

/**
 * The header value of `peer`: percent-encoded JSON, so any id is a legal header value. The
 * supervisor is the only sender; the worker trusts it because it alone can open the private socket.
 */
export function encodePeer(peer: ConnectionPeer): string {
	return encodeURIComponent(JSON.stringify(peer));
}

/** The peer a header value carries, or `undefined` when the value is absent or unreadable. */
export function decodePeer(value: string | null): ConnectionPeer | undefined {
	if (value === null) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(decodeURIComponent(value));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const { connectionId, clientId, scopes, build } = parsed as Record<string, unknown>;
	if (typeof connectionId !== "string" || connectionId === "") return undefined;
	if (!isScopes(scopes)) return undefined;
	if (clientId !== undefined && typeof clientId !== "string") return undefined;
	if (build !== undefined && typeof build !== "string") return undefined;

	// Rebuilt from the fields the type defines, so nothing else a sender added survives.
	return {
		connectionId,
		...(clientId === undefined ? {} : { clientId }),
		scopes,
		...(build === undefined ? {} : { build }),
	};
}

function isScopes(value: unknown): value is readonly Scope[] {
	return (
		Array.isArray(value) && value.every((scope) => (SCOPES as readonly unknown[]).includes(scope))
	);
}
