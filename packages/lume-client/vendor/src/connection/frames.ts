import type { Frame } from "@repo/protocol";
import { tracing } from "@repo/trace";

/**
 * Frame type definitions live in `@repo/protocol` (the protocol owns the wire
 * contract); this module re-exports them and owns the encode/decode runtime.
 */
export type { ClientFrame, Frame, ServerFrame } from "@repo/protocol";

// Bound diagnostic volume: one synchronous CPU slice per 32 operations in each codec direction.
let encodeSamples = 0;
let decodeSamples = 0;

/** Encode one frame as a newline-delimited JSON line. */
export function encodeFrame(frame: Frame): string {
	const traceSpan =
		tracing.enabled && (++encodeSamples & 31) === 0
			? tracing.syncSpan("protocol.encode", "host.work.sampled")
			: undefined;
	try {
		return `${JSON.stringify(frame)}\n`;
	} finally {
		traceSpan?.end();
	}
}

function isFrame(value: unknown): value is Frame {
	if (typeof value !== "object" || value === null) return false;
	const t = (value as { t?: unknown }).t;
	const id = (value as { id?: unknown }).id;
	return (
		typeof id === "string" &&
		(t === "req" || t === "res" || t === "err" || t === "open" || t === "ev" || t === "end")
	);
}

/** Default hard cap for one frame line; prevents unbounded buffering. */
export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** A peer exceeded the per-frame byte cap; the transport must close. */
export class FrameLimitError extends Error {
	constructor(limit: number) {
		super(`frame exceeds ${limit} byte limit`);
		this.name = "FrameLimitError";
	}
}

export interface FrameDecoderOptions {
	/** Hard cap in encoded UTF-8 bytes for one buffered frame line. */
	readonly maxFrameBytes?: number;
}

/** Incremental newline-delimited JSON decoder for byte or string chunks. */
export class FrameDecoder {
	#buffer = "";
	/** Encoded UTF-8 byte count of #buffer, tracked incrementally. */
	#bufferBytes = 0;
	readonly #decoder = new TextDecoder();
	readonly #encoder = new TextEncoder();
	readonly #maxFrameBytes: number;

	constructor(options: FrameDecoderOptions = {}) {
		this.#maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
	}

	/** The cap on one frame, in encoded UTF-8 bytes. */
	get maxFrameBytes(): number {
		return this.#maxFrameBytes;
	}

	/** A transport-added final newline participates in decoding, but not wire byte observation. */
	push(chunk: string | Uint8Array, syntheticNewline = false): Frame[] {
		if (typeof chunk === "string") {
			this.#buffer += chunk;
			this.#bufferBytes += this.#encoder.encode(chunk).byteLength;
		} else {
			const text = this.#decoder.decode(chunk, { stream: true });
			this.#buffer += text;
			this.#bufferBytes += this.#encoder.encode(text).byteLength;
		}

		const frames: Frame[] = [];
		let index = this.#buffer.indexOf("\n");
		while (index >= 0) {
			const rawLine = this.#buffer.slice(0, index);
			const line = rawLine.trim();
			this.#buffer = this.#buffer.slice(index + 1);
			const bytes = this.#encoder.encode(rawLine).byteLength + 1;
			this.#bufferBytes -= bytes;

			if (this.#encoder.encode(line).byteLength > this.#maxFrameBytes) {
				throw new FrameLimitError(this.#maxFrameBytes);
			}
			if (line.length > 0) {
				const frame = decodeFrameLine(line);
				if (frame !== undefined) {
					frames.push(frame);
					if (tracing.enabled)
						tracing.tally(
							"protocol.received",
							"protocol",
							{
								count: 1,
								bytes: bytes - (syntheticNewline && this.#buffer.length === 0 ? 1 : 0),
							},
							{ kind: frame.t },
						);
				}
			}
			index = this.#buffer.indexOf("\n");
		}

		// Check the remaining tail even when this chunk also contained complete frame lines.
		if (this.#bufferBytes > this.#maxFrameBytes) {
			this.#buffer = "";
			this.#bufferBytes = 0;
			throw new FrameLimitError(this.#maxFrameBytes);
		}

		return frames;
	}
}

/** Decode one frame line; malformed input yields undefined rather than throwing. */
export function decodeFrameLine(line: string): Frame | undefined {
	const traceSpan =
		tracing.enabled && (++decodeSamples & 31) === 0
			? tracing.syncSpan("protocol.decode", "host.work.sampled")
			: undefined;
	try {
		const value: unknown = JSON.parse(line);
		return isFrame(value) ? value : undefined;
	} catch {
		return undefined;
	} finally {
		traceSpan?.end();
	}
}
