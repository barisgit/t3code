import type {
	AppProtocolPort,
	AttachmentSnapshot,
	FiniteOperationName,
	ProtocolRequest,
	ProtocolResponse,
} from "@repo/protocol";
import type { FakeApp } from "./fake-app";

/**
 * Wrap a FakeApp so conformance tests can script it over the wire itself via
 * `test.*` operations — the only way to drive a child-process server, and used
 * uniformly for every transport so all four see identical traffic.
 */
export function createTestPort(app: FakeApp): AppProtocolPort {
	return {
		async request<TOperation extends FiniteOperationName, TId extends string>(
			request: ProtocolRequest<TOperation, TId>,
		): Promise<ProtocolResponse<TOperation, TId>> {
			// `test.*` operations are outside the protocol, so their names, inputs, and results are
			// claimed here rather than typed by `OperationMap`; every other name reaches the fake.
			const op: string = request.op;
			const input = request.input as {
				sessionId: string;
				entryId: string;
				attachmentId: string;
				event: never;
				result: never;
				liveState: AttachmentSnapshot["liveState"];
			};
			const respond = (result: unknown) =>
				({ id: request.id, result }) as ProtocolResponse<TOperation, TId>;
			switch (op) {
				case "test.createSession":
					return respond(app.createSession(input.sessionId));
				case "test.updateSession": {
					app.updateSession(input.sessionId, input.entryId);
					return respond({ ok: true });
				}
				case "test.emitSessionEvent": {
					app.emitSessionEvent(input.attachmentId, input.event);
					return respond({ ok: true });
				}
				case "test.endSessionStream": {
					app.endSessionStream(input.attachmentId, input.result);
					return respond({ ok: true });
				}
				case "test.resetAppStream": {
					app.resetAppStream();
					return respond({ ok: true });
				}
				case "test.setAttachLiveState": {
					app.attachLiveState = input.liveState;
					return respond({ ok: true });
				}
				default:
					return app.request(request);
			}
		},
		observe: <TId extends string>(request: ProtocolRequest<"session.observe", TId>) =>
			app.observe(request),
		observeApp: <TId extends string>(request: ProtocolRequest<"app.observe", TId>) =>
			app.observeApp(request),
		observeCommands: <TId extends string>(request: ProtocolRequest<"command.observe", TId>) =>
			app.observeCommands(request),
	};
}

/**
 * `port` as a host that attaches `attached` whenever `asked` is requested, as one does for a
 * family it has open whose active Session is `attached`. A function is read on each attach, so
 * a test can move the family's active Session between attaches.
 */
export function attachInstead(
	port: AppProtocolPort,
	asked: string,
	attached: string | (() => string),
): AppProtocolPort {
	return {
		...port,
		request: (request) => {
			const op: string = request.op;
			const input = request.input as { sessionId?: string };
			if (op !== "session.attach" || input.sessionId !== asked) return port.request(request);
			return port.request({
				...request,
				input: { ...input, sessionId: typeof attached === "string" ? attached : attached() },
			} as typeof request);
		},
	};
}
