import { SESSION_WIRE_MAX_FRAME_BYTES } from "@repo/session-model";

/** Resource budgets owned by framing and by a served connection. */
export interface WireLimits {
	/** Maximum UTF-8 bytes in one frame, excluding a stream's newline. */
	readonly maxFrameBytes: number;
	/** Unsent bytes at which a transport becomes ready for another frame. */
	readonly highWaterBytes: number;
	/** Raw bytes per inbound frame before authentication succeeds. */
	readonly preauthFrameBytes: number;
	/** Milliseconds from connection start until hello must be admitted. */
	readonly helloMs: number;
	/** Frames held behind a pending hello; one more closes the connection. */
	readonly earlyFrames: number;
	/** Encoded bytes held behind a pending hello. */
	readonly earlyBytes: number;
	/** Unsent answer bytes allowed for a peer that does not take them. */
	readonly bufferedBytes: number;
}

/** Framing and transport readiness, configured where a connection is created. */
export type TransportLimits = Pick<WireLimits, "maxFrameBytes" | "highWaterBytes">;

/** Admission and answer budgets, configured where a connection is served. */
export type ConnectionLimits = Omit<WireLimits, "highWaterBytes">;

/** Defaults shared by the wire's transports and serving entry, without a host dependency. */
export const DEFAULT_WIRE_LIMITS: WireLimits = Object.freeze({
	maxFrameBytes: SESSION_WIRE_MAX_FRAME_BYTES,
	highWaterBytes: 64 * 1024,
	preauthFrameBytes: 16 * 1024,
	helloMs: 5_000,
	earlyFrames: 64,
	earlyBytes: 1024 * 1024,
	bufferedBytes: 16 * 1024 * 1024,
});

/** Larger Node timer delays are clamped to 1 ms; this range is portable across transports. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Resolves resource configuration before a connection acquires streams or timers. */
export function wireLimits(options: Partial<WireLimits> = {}): WireLimits {
	const limits = { ...DEFAULT_WIRE_LIMITS, ...options };
	for (const [key, value] of Object.entries(limits))
		if (!Number.isSafeInteger(value) || value <= 0)
			throw new TypeError(`limits.${key} must be a positive safe integer.`);
	if (limits.helloMs > MAX_TIMER_DELAY_MS)
		throw new TypeError(`limits.helloMs must be at most ${MAX_TIMER_DELAY_MS} milliseconds.`);
	return limits;
}
