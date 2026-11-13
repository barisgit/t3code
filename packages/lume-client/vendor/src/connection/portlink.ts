import type { AppProtocolPort, ConnectionPeer } from "@repo/protocol";
import { createsConnectionResource, dispatchRequest } from "./dispatch";
import type { ServerFrame } from "./frames";
import { ConnectionGrant } from "./grant";
import { PortConnectionScope } from "./scope";
import { type FramedConnection, memoryPair } from "./transport";

/**
 * Serve an `AppProtocolPort` on one framed connection. A port that offers `connect` is served
 * through its own view of this connection, closed when the connection ends, so a launch the
 * client declares belongs to this connection alone. With a `peer` the connection is limited to
 * the scopes the peer holds, and a peer that carries a web `build` must open with a matching
 * `app.hello` (see {@link ConnectionGrant}); without one it is local and unrestricted. This is
 * the single frame-to-port dispatcher: the in-process transport and `@repo/serve` both use it, so
 * in-process clients cross the same JSON-safety and operation boundary as remote ones.
 *
 * Connection scope owns cleanup: on transport close or disposal it cancels active observation
 * iterators and reclaims connection-created attachments and catalog subscriptions on the server,
 * even when the client never sent detach/unsubscribe (hard WebSocket/stdio disconnect), then
 * closes the port's view. Both triggers run the one teardown, once. Returns an awaitable
 * disposer; it also waits for attach and subscribe requests still in flight at close, whose late
 * resources are released as they resolve.
 */
export function servePortConnection(
	shared: AppProtocolPort,
	connection: FramedConnection,
	options: { readonly peer?: ConnectionPeer } = {},
): () => Promise<void> {
	const view = shared.connect?.(options.peer);
	const grant = new ConnectionGrant(options.peer);
	const port = view ?? shared;
	const scope = new PortConnectionScope(port);

	let ended: Promise<void> | undefined;
	const teardown = async (): Promise<void> => {
		try {
			await scope.close();
		} finally {
			view?.close();
		}
	};

	const offClose = connection.onClose(() => {
		scope.beginClose();
		ended ??= teardown();
	});

	const reply = (frame: ServerFrame): void => {
		if (scope.open) connection.send(frame);
	};

	const offFrame = connection.onFrame((frame) => {
		if (frame.t !== "req") return;
		const dispatched = dispatchRequest(port, frame, reply, scope, grant).catch(() => {
			reply({
				t: "err",
				id: frame.id,
				error: { code: "internal", message: "protocol dispatch failed" },
			});
		});
		if (createsConnectionResource(frame.op)) scope.trackCreator(dispatched);
	});

	return async () => {
		offFrame();
		offClose();
		ended ??= teardown();
		await ended;
	};
}

/**
 * In-process transport: bind a live `AppProtocolPort` behind a JSON-copying
 * memory pair so the client sees exactly the encoded-transport contract.
 */
export function portConnection(port: AppProtocolPort): FramedConnection {
	const [client, server] = memoryPair();
	servePortConnection(port, server);
	return client;
}
