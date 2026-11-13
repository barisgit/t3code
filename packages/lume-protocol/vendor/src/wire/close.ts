/**
 * The WebSocket close a host's supervisor sends every client connection when the worker that
 * served it is lost. With {@link SESSION_MOVED_CLOSE} it is one of the two closes with a meaning the
 * protocol gives: a client that sees it opens a new connection and recovers its attachments and
 * subscriptions, because the Sessions were reopened on a fresh worker. Any other close, or no
 * connection at all, means the host stopped. Codes 4000-4999 are reserved for applications.
 */
export const WORKER_LOST_CLOSE = { code: 4001, reason: "worker_lost" } as const;

/**
 * The close a host sends the connections of a Session route when the Session's family moves to
 * another worker. A client reconnects that route exactly as for {@link WORKER_LOST_CLOSE}, through
 * the same restore path, and leaves its other routes untouched.
 */
export const SESSION_MOVED_CLOSE = { code: 4002, reason: "session_moved" } as const;

/**
 * The close a host sends every connection of a network client whose credential ended by
 * revocation, logout or expiry. Unlike the two closes above a client that sees it does not
 * reconnect: the credential it would use is gone.
 */
export const CLIENT_REVOKED_CLOSE = { code: 4003, reason: "client_revoked" } as const;
