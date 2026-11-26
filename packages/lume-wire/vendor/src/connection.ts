import type { Request, Response } from "./frames";
import { DEFAULT_WIRE_LIMITS, type TransportLimits, wireLimits } from "./limits";

/**
 * One framed, ordered, bidirectional connection; both ends see this shape, whatever carries it.
 * Frames arrive as decoded JSON (`unknown`): each end checks the envelope it reads
 * (`parseRequest`, `parseResponse`). `F` is what this end sends: the app protocol's frames unless
 * another protocol runs over the same framing. After close no frame arrives and `onClose` handlers
 * have run.
 *
 * Capacity is one contract on every transport: `send` answers the bytes this end holds that its
 * transport has not taken yet, and `ready()` resolves once that is at most its configured
 * `highWaterBytes` (`HIGH_WATER_BYTES` by default). A
 * sender that awaits `ready()` between frames writes only as fast as the peer reads.
 */
export interface Connection<F = Request | Response> {
	/** The transport is in process or on local stdio. Never inferred from peer-sent data. */
	readonly protected?: boolean;
	/** Queues `frame` and answers the bytes now held unsent; `0` once closed, when it is dropped. */
	send(frame: F): number;
	/** Resolves at the configured high-water mark or once closed. */
	ready(): Promise<void>;
	/** Adds a raw inbound byte cap before decoding/parsing; returns its remover. */
	capFrames(maxBytes: number, exceeded: CloseReason): () => void;
	onFrame(handler: (frame: unknown) => void): () => void;
	/**
	 * Runs once, at once when already closed. `reason` says why the connection ended on its own, or
	 * what either end stated when it closed it.
	 */
	onClose(handler: (reason?: string) => void): () => void;
	/** Frames sent before it go out first; `stated` tells the peer why, where the transport can. */
	close(stated?: CloseReason): Promise<void>;
}

/**
 * Why one end closes a connection: a close code as a web socket states it (RFC 6455), and its
 * reason. A message transport sends both; the pair and byte streams report the reason through
 * `onClose`.
 */
export interface CloseReason {
	readonly code: number;
	readonly reason: string;
}

/** Bytes a connection holds unsent and is still `ready()`: a stream frame or two of headroom. */
export const HIGH_WATER_BYTES = DEFAULT_WIRE_LIMITS.highWaterBytes;

/** How long a closing byte stream gives writes queued before it to reach a peer that is slow. */
const CLOSE_GRACE_MS = 1_000;

/** The cap on one encoded frame, the same as the app protocol's: unbounded buffering is refused. */
export const MAX_FRAME_BYTES = DEFAULT_WIRE_LIMITS.maxFrameBytes;

const utf8 = new TextEncoder();

/** The UTF-8 bytes of `value`'s JSON text: what it takes in a frame, as the frame cap counts. */
export function jsonBytes(value: unknown): number {
	return utf8.encode(JSON.stringify(value)).byteLength;
}

/** Whether `frame` fits under `max` bytes on the wire, its newline left out, as `jsonBytes` counts. */
export function fitsFrame(frame: Request | Response, max = MAX_FRAME_BYTES): boolean {
	return fitsText(JSON.stringify(frame), max);
}

function fitsText(text: string, max: number): boolean {
	// A UTF-16 unit takes at most three UTF-8 bytes, so most frames are told without encoding.
	return text.length <= max && (text.length * 3 <= max || utf8.encode(text).byteLength <= max);
}

/** An RFC 6455 close reason: at most 123 UTF-8 bytes, without cutting a character. */
export function webSocketReason(reason: string): string {
	const head = reason.slice(0, 123).toWellFormed();
	const encoded = utf8.encode(head);
	if (encoded.byteLength <= 123) return head;
	let end = 123;
	while (((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(encoded.subarray(0, end));
}

/** A peer exceeded the byte cap on one frame; the connection closes. */
export class FrameLimitError extends Error {
	constructor(readonly limit: number) {
		super(`frame exceeds ${limit} byte limit`);
		this.name = "FrameLimitError";
	}
}

/** One frame as a line of newline-delimited JSON, the framing of the app protocol's stdio. */
export function encodeFrame(frame: unknown): string {
	return `${JSON.stringify(frame)}\n`;
}

/**
 * Splits a byte stream into frames at newlines. A line that is not JSON is dropped: with no id to
 * answer, nothing can be said about it. A line, or an unfinished tail, past the cap throws.
 */
export class FrameDecoder {
	#buffer = "";
	#bufferBytes = 0;
	readonly #text = new TextDecoder();
	readonly #maxFrameBytes: number | (() => number);

	constructor(maxFrameBytes: number | (() => number) = MAX_FRAME_BYTES) {
		if (typeof maxFrameBytes === "number") wireLimits({ maxFrameBytes });
		this.#maxFrameBytes = maxFrameBytes;
	}

	push(chunk: Uint8Array): unknown[] {
		const frames: unknown[] = [];
		let at = 0;
		while (at < chunk.byteLength) {
			const max =
				typeof this.#maxFrameBytes === "number" ? this.#maxFrameBytes : this.#maxFrameBytes();
			const room = max - this.#bufferBytes;
			if (room < 0) throw new FrameLimitError(max);
			// LF cannot occur inside UTF-8 multibyte sequences. Search only the remaining
			// allowance plus its delimiter, refusing an oversized chunk before decoding.
			const part = chunk.subarray(at, at + room + 1);
			const end = part.indexOf(10);
			if (end < 0) {
				if (part.byteLength > room) throw new FrameLimitError(max);
				this.#buffer += this.#text.decode(part, { stream: true });
				this.#bufferBytes += part.byteLength;
				break;
			}
			this.#buffer += this.#text.decode(part.subarray(0, end + 1), { stream: true });
			const frame = decodeLine(this.#buffer.slice(0, -1));
			this.#buffer = "";
			this.#bufferBytes = 0;
			if (frame !== undefined) frames.push(frame);
			at += end + 1;
		}
		return frames;
	}
}

function decodeLine(line: string): unknown {
	if (line.trim().length === 0) return undefined;
	try {
		return JSON.parse(line);
	} catch {
		// Malformed input is data, not a crash of the reader: the line carries no id to answer.
		return undefined;
	}
}

type FrameHandler = (frame: unknown) => void;
type CloseHandler = (reason?: string) => void;

/**
 * One end's handlers and the bytes it holds unsent; after close it drops frames, runs a late close
 * handler at once and is always ready.
 */
class Hub {
	readonly #caps = new Set<{ readonly bytes: number; readonly exceeded: CloseReason }>();
	readonly #frames = new Set<FrameHandler>();
	readonly #closes = new Set<CloseHandler>();
	readonly #waiting = new Set<() => void>();
	#held = 0;
	closed = false;

	constructor(readonly highWaterBytes: number) {}

	capFrames(bytes: number, exceeded: CloseReason): () => void {
		const cap = { bytes, exceeded };
		this.#caps.add(cap);
		return () => this.#caps.delete(cap);
	}

	frameLimit(max: number): number {
		let limit = max;
		for (const cap of this.#caps) limit = Math.min(limit, cap.bytes);
		return limit;
	}

	exceeded(limit: number): CloseReason {
		for (const cap of this.#caps) if (cap.bytes === limit) return cap.exceeded;
		return { code: 1009, reason: new FrameLimitError(limit).message };
	}

	/** Complete frames share one raw-cap rule and JSON decoder, independent of their carrier. */
	receive(raw: string | Uint8Array, max: number, refuse: (stated: CloseReason) => void): void {
		if (this.closed) return;
		const limit = this.frameLimit(max);
		const fits = typeof raw === "string" ? fitsText(raw, limit) : raw.byteLength <= limit;
		if (!fits) {
			refuse(this.exceeded(limit));
			return;
		}
		const frame = decodeLine(
			typeof raw === "string" ? raw : new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw),
		);
		if (frame !== undefined) this.emitFrame(frame);
	}

	/** Counts `bytes` as held until `release`; answers what is held now. */
	hold(bytes: number): number {
		this.#held += bytes;
		return this.#held;
	}

	release(bytes: number): void {
		this.#held -= bytes;
		if (this.#held <= this.highWaterBytes) this.#wake();
	}

	ready(): Promise<void> {
		if (this.closed || this.#held <= this.highWaterBytes) return Promise.resolve();
		return new Promise((done) => this.#waiting.add(done));
	}

	#wake(): void {
		for (const done of [...this.#waiting]) done();
		this.#waiting.clear();
	}

	emitFrame(frame: unknown): void {
		if (this.closed) return;
		for (const handler of [...this.#frames]) handler(frame);
	}

	emitClose(reason?: string): void {
		if (this.closed) return;
		this.closed = true;
		for (const handler of [...this.#closes]) handler(reason);
		this.#frames.clear();
		this.#closes.clear();
		this.#caps.clear();
		this.#wake();
	}

	onFrame(handler: FrameHandler): () => void {
		this.#frames.add(handler);
		return () => this.#frames.delete(handler);
	}

	onClose(handler: CloseHandler): () => void {
		if (this.closed) {
			handler();
			return () => undefined;
		}
		this.#closes.add(handler);
		return () => this.#closes.delete(handler);
	}
}

/**
 * Two connected ends in one process. Each complete frame uses the shared message decoder, cap
 * included, so what crosses follows the same rules (no functions, no `undefined` properties, no
 * prototypes, at most `maxFrameBytes`), and it arrives in a later microtask, never inside `send`;
 * a frame is held until then. Closing either end closes both with what it stated; an oversized
 * frame closes both with the reason.
 */
export function memoryPair<F = Request | Response>(
	options: Partial<TransportLimits> = {},
): readonly [Connection<F>, Connection<F>] {
	const { maxFrameBytes, highWaterBytes } = wireLimits(options);
	const hubs = [new Hub(highWaterBytes), new Hub(highWaterBytes)] as const;
	const bytes = new TextEncoder();
	const closeBoth = (reason?: string) => {
		hubs[0].emitClose(reason);
		hubs[1].emitClose(reason);
	};
	const end = (self: 0 | 1): Connection<F> => {
		const hub = hubs[self];
		const peer = hubs[self === 0 ? 1 : 0];
		const refuse = (stated: CloseReason) => closeBoth(stated.reason);
		return {
			protected: true,
			send(frame) {
				if (hub.closed) return 0;
				// A toJSON may return undefined; preserve encodeFrame's string coercion.
				const text = `${JSON.stringify(frame)}`;
				const size = bytes.encode(text).byteLength + 1;
				queueMicrotask(() => {
					hub.release(size);
					try {
						peer.receive(text, maxFrameBytes, refuse);
					} catch (error) {
						closeBoth(error instanceof Error ? error.message : "frame error");
					}
				});
				return hub.hold(size);
			},
			ready: () => hub.ready(),
			capFrames: (max, exceeded) => hub.capFrames(max, exceeded),
			onFrame: (handler) => hub.onFrame(handler),
			onClose: (handler) => hub.onClose(handler),
			async close(stated) {
				// After frames already sent: a close never overtakes the answer before it.
				queueMicrotask(() => closeBoth(stated?.reason));
			},
		};
	};
	return [end(0), end(1)];
}

/** Settles once `promise` does or `ms` passed, whichever is first; never rejects. */
async function settledWithin(ms: number, promise: Promise<unknown>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<void>((done) => {
		timer = setTimeout(done, ms);
	});
	try {
		await Promise.race([
			promise.then(
				() => undefined,
				() => undefined,
			),
			late,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A connection over a byte stream pair (a child's stdio, the process's own, a socket), with web
 * streams only. A frame is held until its write is taken. Every end goes through one teardown:
 * the end of the readable side and a close give writes queued before them up to `CLOSE_GRACE_MS`
 * to reach the peer, a failed write or an oversized frame gives none, and then the reader is
 * cancelled and the writer aborted, so the streams are released and `close()` never waits on a
 * peer that stopped reading.
 */
export function streamConnection<F = Request | Response>(
	streams: {
		// Only a default reader is used. Full stream types disagree on BYOB and runtime helpers.
		readonly readable: {
			getReader(): {
				read(): Promise<
					{ done: false; value: Uint8Array } | { done: true; value?: Uint8Array | undefined }
				>;
				cancel(reason?: string): Promise<void>;
			};
		};
		readonly writable: WritableStream<Uint8Array>;
	},
	options: Partial<TransportLimits> = {},
): Connection<F> {
	const { maxFrameBytes, highWaterBytes } = wireLimits(options);
	const hub = new Hub(highWaterBytes);
	const decoder = new FrameDecoder(() => hub.frameLimit(maxFrameBytes));
	const bytes = new TextEncoder();
	const reader = streams.readable.getReader();
	const writer = streams.writable.getWriter();
	const failure = (error: unknown, otherwise: string) =>
		error instanceof Error ? error.message : otherwise;

	let ending: Promise<void> | undefined;
	const end = (reason: string | undefined, flush: boolean): Promise<void> => {
		ending ??= (async () => {
			hub.emitClose(reason);
			if (flush) await settledWithin(CLOSE_GRACE_MS, writer.close());
			// Neither is awaited: an abort finishes only once the write in flight does, which a
			// peer that stopped reading never allows. A pending read ends at the cancel.
			writer.abort(reason).catch(() => undefined);
			reader.cancel(reason).catch(() => undefined);
		})();
		return ending;
	};

	const pump = (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				for (const frame of decoder.push(value)) hub.emitFrame(frame);
			}
		} catch (error) {
			return end(
				error instanceof FrameLimitError
					? hub.exceeded(error.limit).reason
					: failure(error, "stream error"),
				false,
			);
		}
		return end("end of stream", true);
	})();

	return {
		send(frame) {
			if (hub.closed) return 0;
			const line = bytes.encode(encodeFrame(frame));
			writer.write(line).then(
				() => hub.release(line.byteLength),
				(error: unknown) => end(failure(error, "write failed"), false),
			);
			return hub.hold(line.byteLength);
		},
		ready: () => hub.ready(),
		capFrames: (max, exceeded) => hub.capFrames(max, exceeded),
		onFrame: (handler) => hub.onFrame(handler),
		onClose: (handler) => hub.onClose(handler),
		async close(stated) {
			await end(stated?.reason, true);
			await pump;
		},
	};
}

/** The far side of a message transport: what `messageConnection` sends and closes through. */
export interface MessageSocket {
	/** Sends one message and calls `taken` once the transport no longer holds it. */
	send(text: string, taken: () => void): void;
	close(code: number, reason: string): void;
}

/** A connection over a message transport, and how the transport feeds it. */
export interface MessageConnection<F = Request | Response> {
	readonly connection: Connection<F>;
	/** One message as it arrived: a frame, or nothing for one that is not JSON. */
	receive(raw: string | Uint8Array): void;
	/** The transport ended on its own. */
	ended(reason?: string): void;
}

/**
 * A connection over a message transport, such as a web socket, with one frame per message: both
 * ends of the URL transport use it. A message is held until the socket says it was taken. A
 * message past `maxFrameBytes` closes it with the reason (1009), as a line past the cap does on a
 * byte stream; a close sends the stated code and reason, 1000 when none was stated.
 */
export function messageConnection<F = Request | Response>(
	socket: MessageSocket,
	options: Partial<TransportLimits> = {},
): MessageConnection<F> {
	const { maxFrameBytes, highWaterBytes } = wireLimits(options);
	const hub = new Hub(highWaterBytes);
	const bytes = new TextEncoder();
	const refuse = (stated: CloseReason) => {
		const reason = webSocketReason(stated.reason);
		hub.emitClose(reason);
		socket.close(stated.code, reason);
	};
	return {
		connection: {
			send(frame) {
				if (hub.closed) return 0;
				const text = JSON.stringify(frame);
				const size = bytes.encode(text).byteLength;
				const held = hub.hold(size);
				socket.send(text, () => hub.release(size));
				return held;
			},
			ready: () => hub.ready(),
			capFrames: (max, exceeded) => hub.capFrames(max, exceeded),
			onFrame: (handler) => hub.onFrame(handler),
			onClose: (handler) => hub.onClose(handler),
			async close(stated) {
				const reason = stated === undefined ? undefined : webSocketReason(stated.reason);
				hub.emitClose(reason);
				socket.close(stated?.code ?? 1000, webSocketReason(reason ?? "closed"));
			},
		},
		receive: (raw) => hub.receive(raw, maxFrameBytes, refuse),
		ended: (reason) => hub.emitClose(reason),
	};
}
