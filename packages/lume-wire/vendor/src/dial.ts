// A connection to a server's URL: one WebSocket, one frame per message. The only entry of the wire
// that loads a runtime's sockets, through the `WebSocket` global that Bun, Node 22 and browsers
// share, so the root and a client in process stay free of them.
import { type Connection, messageConnection, webSocketReason } from "./connection";
import { type TransportLimits, wireLimits } from "./limits";

/**
 * A connection to the `url` a server's `serve` returned (`ws://host:port/`). Frames sent before the
 * socket opens go out once it does, in order, and are held until then; the `WebSocket` global says
 * nothing of what it buffers after, so a sent frame counts as taken. A socket that cannot open
 * closes the connection with the reason, so the client's `connect` rejects with `unreachable`.
 * `signal` cancels only the opening socket, discarding frames it has not sent.
 */
export function dial(
	url: string,
	{
		signal,
		...options
	}: Partial<TransportLimits> & { readonly signal?: AbortSignal | undefined } = {},
): Connection {
	signal?.throwIfAborted();
	const limits = wireLimits(options);
	const socket = new WebSocket(url);
	const pending: { readonly text: string; readonly taken: () => void }[] = [];
	let closing: { readonly code: number; readonly reason: string } | undefined;

	const framed = messageConnection(
		{
			send(text, taken) {
				if (socket.readyState === WebSocket.CONNECTING) pending.push({ text, taken });
				else {
					socket.send(text);
					taken();
				}
			},
			close(code, reason) {
				// Frames already sent go out before the close; one still waiting for the socket waits too.
				if (socket.readyState === WebSocket.CONNECTING) closing = { code, reason };
				else socket.close(code, webSocketReason(reason));
			},
		},
		limits,
	);
	// Unlike graceful close, cancellation must not wait for the upgrade or send a late hello.
	const abort = () => {
		pending.length = 0;
		socket.close();
		framed.ended();
	};
	signal?.addEventListener("abort", abort, { once: true });
	socket.addEventListener("open", () => {
		signal?.removeEventListener("abort", abort);
		for (const { text, taken } of pending.splice(0)) {
			socket.send(text);
			taken();
		}
		if (closing !== undefined) socket.close(closing.code, webSocketReason(closing.reason));
	});
	socket.addEventListener("message", (message) => {
		if (typeof message.data === "string") framed.receive(message.data);
	});
	// An `error` is always followed by `close`, which carries the reason.
	socket.addEventListener("close", (closed) => {
		signal?.removeEventListener("abort", abort);
		framed.ended(closed.reason || `The socket to ${url} closed (${closed.code}).`);
	});
	return framed.connection;
}
