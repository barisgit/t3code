import { SESSION_LIST_MAX_LIMIT } from "@repo/session-model";

/** Client-owned read resources; none changes fold output or the shared request contract. */
export interface ClientLimits {
	/** Unread change-feed bytes before replacing the backlog with one reset. */
	readonly feedBufferBytes: number;
	/** Soft retained transcript-unit budget; watch-held units and open turns may exceed it. */
	readonly bytes: number;
	/** Transcript page target, capped by the serving host. */
	readonly pageBytes: number;
	/** Default catalog page size and initial recent window; queries may override it. */
	readonly catalogRows: number;
}

/** Resource defaults of a client, independent of transport and host capacities. */
export const DEFAULT_CLIENT_LIMITS: ClientLimits = Object.freeze({
	feedBufferBytes: 16 * 1024 * 1024,
	bytes: 4 * 1024 * 1024,
	pageBytes: 1024 * 1024,
	catalogRows: 500,
});

/** Resolves resource configuration before connecting, subscribing or opening a reader. */
export function clientLimits(options: Partial<ClientLimits> = {}): ClientLimits {
	const limits = { ...DEFAULT_CLIENT_LIMITS, ...options };
	for (const [key, value] of Object.entries(limits))
		if (!Number.isSafeInteger(value) || value <= 0)
			throw new TypeError(`limits.${key} must be a positive safe integer.`);
	if (limits.catalogRows > SESSION_LIST_MAX_LIMIT)
		throw new TypeError(`limits.catalogRows must be at most ${SESSION_LIST_MAX_LIMIT} rows.`);
	return limits;
}
