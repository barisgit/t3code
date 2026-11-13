import { tracing } from "@repo/trace";
import type { Frame, FrameDecoderOptions } from "./frames";
import { encodeFrame, FrameDecoder } from "./frames";

const traceEncoder = new TextEncoder();

/**
 * One framed, ordered, bidirectional connection. Every transport kind —
 * in-process port, stdio child, socket/WebSocket, and custom — presents this
 * contract, so the client above it is transport-blind.
 */
export interface FramedConnection {
	send(frame: Frame): void;
	onFrame(handler: (frame: Frame) => void): () => void;
	onClose(handler: (reason?: string) => void): () => void;
	close(): Promise<void>;
	/**
	 * The largest frame this endpoint accepts in bytes, when it enforces one. What a peer's reply
	 * must fit in, so a reader that sizes its requests (asset ranges) stays inside it.
	 */
	readonly maxFrameBytes?: number;
}

type FrameHandler = (frame: Frame) => void;
type CloseHandler = (reason?: string) => void;

/**
 * Fans one endpoint's frames and close out to its handlers. After close it drops frames and
 * handlers, and a late `onClose` handler runs at once.
 */
export class FrameHub {
	readonly #frameHandlers = new Set<FrameHandler>();
	readonly #closeHandlers = new Set<CloseHandler>();
	#closed = false;

	get closed(): boolean {
		return this.#closed;
	}

	emitFrame(frame: Frame): void {
		if (this.#closed) return;
		for (const handler of [...this.#frameHandlers]) handler(frame);
	}

	emitClose(reason?: string): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const handler of [...this.#closeHandlers]) handler(reason);
		this.#frameHandlers.clear();
		this.#closeHandlers.clear();
	}

	onFrame(handler: FrameHandler): () => void {
		this.#frameHandlers.add(handler);
		return () => this.#frameHandlers.delete(handler);
	}

	onClose(handler: CloseHandler): () => void {
		if (this.#closed) {
			handler();
			return () => undefined;
		}
		this.#closeHandlers.add(handler);
		return () => this.#closeHandlers.delete(handler);
	}
}

/**
 * Two connected in-memory endpoints. Every frame is JSON-serialized and parsed,
 * so payloads follow the same rules as an encoded transport: functions and
 * undefined object properties are dropped (or become null in arrays), class
 * instances lose their prototypes, and cyclic values throw.
 */
export function memoryPair(): readonly [FramedConnection, FramedConnection] {
	const hubs = [new FrameHub(), new FrameHub()] as const;

	const make = (self: 0 | 1): FramedConnection => ({
		send(frame) {
			const encoded = JSON.stringify(frame);
			const copy = JSON.parse(encoded) as Frame;
			const bytes = tracing.enabled ? traceEncoder.encode(encoded).byteLength + 1 : undefined;
			if (bytes !== undefined)
				tracing.tally("protocol.sent", "protocol", { count: 1, bytes }, { kind: frame.t });
			queueMicrotask(() => {
				const peer = hubs[self === 0 ? 1 : 0];
				if (tracing.enabled && bytes !== undefined && !peer.closed) {
					tracing.tally("protocol.received", "protocol", { count: 1, bytes }, { kind: copy.t });
				}
				peer.emitFrame(copy);
			});
		},
		onFrame: (handler) => hubs[self].onFrame(handler),
		onClose: (handler) => hubs[self].onClose(handler),
		close: async () => {
			hubs[0].emitClose();
			hubs[1].emitClose();
		},
	});

	return [make(0), make(1)];
}

/**
 * Framed connection over a byte stream pair (a spawned child's stdio or an
 * injected duplex socket). Uses web-standard streams only.
 */
export function streamConnection(
	options: {
		readonly readable: ReadableStream<Uint8Array>;
		readonly writable: WritableStream<Uint8Array>;
	},
	decoderOptions: FrameDecoderOptions = {},
): FramedConnection {
	const hub = new FrameHub();
	const decoder = new FrameDecoder(decoderOptions);
	const encoder = new TextEncoder();
	const writer = options.writable.getWriter();
	const reader = options.readable.getReader();

	const pump = (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				for (const frame of decoder.push(value)) hub.emitFrame(frame);
			}
			hub.emitClose();
		} catch (error) {
			hub.emitClose(error instanceof Error ? error.message : "stream error");
		}
	})();

	let closing: Promise<void> | undefined;
	let pendingWrites = 0;
	return {
		maxFrameBytes: decoder.maxFrameBytes,
		send(frame) {
			const bytes = encoder.encode(encodeFrame(frame));
			pendingWrites += 1;
			writer.write(bytes).then(
				() => {
					pendingWrites -= 1;
				},
				() => {
					pendingWrites -= 1;
					hub.emitClose();
				},
			);
			if (tracing.enabled)
				tracing.tally(
					"protocol.sent",
					"protocol",
					{
						count: 1,
						bytes: bytes.byteLength,
					},
					{ kind: frame.t },
				);
		},
		onFrame: (handler) => hub.onFrame(handler),
		onClose: (handler) => hub.onClose(handler),
		close: () => {
			closing ??= (async () => {
				hub.emitClose();
				// An abort can itself await a backpressured write. Observe it without making
				// peer consumption part of close; release our writer lease below either way.
				if (pendingWrites === 0) await writer.close().catch(() => undefined);
				else writer.abort().catch(() => undefined);
				await reader.cancel().catch(() => undefined);
				await pump;
				// Ownership ends only after the pump's pending read has settled.
				reader.releaseLock();
				writer.releaseLock();
			})();
			return closing;
		},
	};
}

/**
 * Framed connection over a web-standard WebSocket (ws:// or wss:// URL). A close the server sent
 * with a reason reaches `onClose` handlers as that reason. `signal` bounds opening only: aborting
 * before open closes the connecting socket; once open its caller owns the connection's lifetime.
 */
export function webSocketConnection(
	url: string | URL,
	decoderOptions: FrameDecoderOptions & { readonly signal?: AbortSignal } = {},
): Promise<FramedConnection> {
	return new Promise((resolve, reject) => {
		const { signal } = decoderOptions;
		signal?.throwIfAborted();
		const socket = new WebSocket(url);
		const stopWaiting = () => signal?.removeEventListener("abort", abort);
		const abort = () => {
			stopWaiting();
			socket.close();
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
		const hub = new FrameHub();
		const decoder = new FrameDecoder(decoderOptions);

		socket.addEventListener("message", (event) => {
			const data: unknown = event.data;
			if (typeof data === "string") {
				try {
					const syntheticNewline = !data.endsWith("\n");
					for (const frame of decoder.push(
						syntheticNewline ? `${data}\n` : data,
						syntheticNewline,
					)) {
						hub.emitFrame(frame);
					}
				} catch (error) {
					socket.close();
					hub.emitClose(error instanceof Error ? error.message : "frame limit exceeded");
				}
			}
		});

		socket.addEventListener("close", (event) => {
			stopWaiting();
			hub.emitClose(event.reason || undefined);
			reject(new Error("websocket closed before opening"));
		});
		socket.addEventListener("error", () => {
			stopWaiting();
			hub.emitClose("websocket error");
			reject(new Error("websocket connection failed"));
		});

		socket.addEventListener("open", () => {
			stopWaiting();
			resolve({
				maxFrameBytes: decoder.maxFrameBytes,
				send(frame) {
					const encoded = encodeFrame(frame);
					socket.send(encoded);
					if (tracing.enabled)
						tracing.tally(
							"protocol.sent",
							"protocol",
							{
								count: 1,
								bytes: traceEncoder.encode(encoded).byteLength,
							},
							{ kind: frame.t },
						);
				},
				onFrame: (handler) => hub.onFrame(handler),
				onClose: (handler) => hub.onClose(handler),
				close: async () => {
					socket.close();
					hub.emitClose();
				},
			});
		});
	});
}
