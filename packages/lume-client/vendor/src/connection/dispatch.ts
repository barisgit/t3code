import type {
	AppObserveResponse,
	AppProtocolPort,
	CommandObserveResponse,
	FiniteOperationName,
	OperationName,
	ProtocolRequest,
	SessionObserveResponse,
} from "@repo/protocol";
import type { ClientFrame, ServerFrame } from "./frames";
import type { ConnectionGrant } from "./grant";
import type { PortConnectionScope } from "./scope";

export type Reply = (frame: ServerFrame) => void;

type ObservationOperation = "session.observe" | "app.observe" | "command.observe";

type ObservationResponse = SessionObserveResponse | AppObserveResponse | CommandObserveResponse;

type ObservationStream = AsyncIterable<unknown> & { readonly completion: Promise<unknown> };

const observationOperations: ReadonlySet<string> = new Set<ObservationOperation>([
	"session.observe",
	"app.observe",
	"command.observe",
]);

/** Finite operations whose result is a connection-owned server resource. */
const creatingOperations: ReadonlySet<string> = new Set<FiniteOperationName>([
	"session.attach",
	"command.subscribe",
	"app.subscribe",
]);

/**
 * Answer one request frame through `port`: a finite operation gets one `res` or `err`, an
 * observation gets `open`, its events, and `end`. A request the connection's `grant` does not
 * permit, or one naming a resource `scope` does not own, is refused before it reaches the port;
 * the grant is asked first, so a refused request touches nothing. Resources a request creates or
 * releases are recorded in `scope` before the reply. Rejects only on an unexpected failure,
 * which the caller reports.
 */
export async function dispatchRequest(
	port: AppProtocolPort,
	frame: ClientFrame,
	reply: Reply,
	scope: PortConnectionScope,
	grant: ConnectionGrant,
): Promise<void> {
	const forbidden = grant.refusal(frame);
	if (forbidden !== undefined) {
		reply({ t: "err", id: frame.id, error: forbidden });
		return;
	}

	if (!isRecord(frame.input)) {
		reply({
			t: "err",
			id: frame.id,
			error: { code: "invalid_request", message: "request input must be an object" },
		});
		return;
	}

	const refusal = scope.authorize(frame.op, frame.input);
	if (refusal !== undefined) {
		reply({ t: "err", id: frame.id, error: refusal });
		return;
	}

	if (isObservationOperation(frame.op)) {
		await serveObservation(port, frame, frame.op, reply, scope);
		return;
	}
	await serveFiniteOperation(port, frame, frame.input, grant.watching(frame, reply), scope);
}

/** True when the request may create a resource, so connection close must wait for it. */
export function createsConnectionResource(op: string): boolean {
	return creatingOperations.has(op);
}

async function serveObservation(
	port: AppProtocolPort,
	frame: ClientFrame,
	op: ObservationOperation,
	reply: Reply,
	scope: PortConnectionScope,
): Promise<void> {
	const response = await openObservation(port, frame.id, op, frame.input);
	if ("error" in response) {
		reply({ t: "err", id: frame.id, error: response.error });
		return;
	}

	reply({ t: "open", id: frame.id });
	await pumpObservation(response.stream, frame.id, reply, scope);
}

function openObservation(
	port: AppProtocolPort,
	id: string,
	op: ObservationOperation,
	input: unknown,
): Promise<ObservationResponse> {
	switch (op) {
		case "session.observe":
			return port.observe(claimedRequest(id, op, input));
		case "app.observe":
			return port.observeApp(claimedRequest(id, op, input));
		case "command.observe":
			return port.observeCommands(claimedRequest(id, op, input));
	}
}

/** Forward events until the stream ends, or stop after the first event delivered past close. */
async function pumpObservation(
	stream: ObservationStream,
	id: string,
	reply: Reply,
	scope: PortConnectionScope,
): Promise<void> {
	const iterator = stream[Symbol.asyncIterator]();
	const forget = scope.retainIterator(iterator);

	try {
		for (;;) {
			const next = await iterator.next();
			if (next.done === true) break;
			reply({ t: "ev", id, envelope: next.value });
			if (!scope.open) {
				await iterator.return?.().then(
					() => undefined,
					() => undefined,
				);
				return;
			}
		}
		reply({ t: "end", id, result: await stream.completion });
	} finally {
		forget();
	}
}

async function serveFiniteOperation(
	port: AppProtocolPort,
	frame: ClientFrame,
	input: Readonly<Record<string, unknown>>,
	reply: Reply,
	scope: PortConnectionScope,
): Promise<void> {
	// A name outside the protocol, such as a test port's own operation, still reaches the port,
	// which answers an operation it does not serve with `unsupported_operation`.
	const op = frame.op as FiniteOperationName;
	const response = await port.request(claimedRequest(frame.id, op, frame.input));
	if (response.error !== undefined) {
		reply({ t: "err", id: frame.id, error: response.error });
		return;
	}

	const { result } = response;
	// Adoption and release run in the turn of the port's answer, and so does the reply unless a
	// resource created after close must be released first. A request arriving right after a
	// successful unsubscribe or detach is already refused, and a close queued right behind the
	// answer cannot overtake the reply.
	if (createsConnectionResource(frame.op)) {
		const lateRelease = adoptCreatedResource(scope, frame.op, frame.id, result);
		if (lateRelease !== undefined) await lateRelease;
	} else {
		releaseNamedResource(scope, frame.op, input);
	}
	reply({ t: "res", id: frame.id, result });
}

/**
 * Record the created resource in `scope`. Returns the release of a resource created after close,
 * which the scope releases instead of recording; undefined otherwise.
 */
function adoptCreatedResource(
	scope: PortConnectionScope,
	op: string,
	requestId: string,
	result: unknown,
): Promise<unknown> | undefined {
	if (op === "session.attach") {
		const attachmentId = (result as { attachmentId?: unknown }).attachmentId;
		return typeof attachmentId === "string"
			? scope.adoptAttachment(attachmentId, requestId)
			: undefined;
	}

	const subscriptionId = (result as { subscriptionId?: unknown }).subscriptionId;
	if (typeof subscriptionId !== "string") return undefined;
	if (op === "command.subscribe") return scope.adoptCommandSubscription(subscriptionId, requestId);
	if (op === "app.subscribe") return scope.adoptAppSubscription(subscriptionId, requestId);
	return undefined;
}

function releaseNamedResource(
	scope: PortConnectionScope,
	op: string,
	input: Readonly<Record<string, unknown>>,
): void {
	if (op === "session.detach") {
		if (typeof input.attachmentId === "string") scope.releaseAttachment(input.attachmentId);
	} else if (op === "app.leave") {
		scope.releaseAttachments();
	} else if (op === "app.unsubscribe") {
		if (typeof input.subscriptionId === "string")
			scope.releaseAppSubscription(input.subscriptionId);
	} else if (op === "command.unsubscribe") {
		if (typeof input.subscriptionId === "string") {
			scope.deactivateCommandSubscription(input.subscriptionId);
		}
	}
}

/**
 * The request a frame claims to be. Frame input is unchecked: the port validates each operation's
 * input and answers a malformed one with a protocol error, so this assertion is the wire's one
 * trust boundary.
 */
function claimedRequest<TOperation extends OperationName>(
	id: string,
	op: TOperation,
	input: unknown,
): ProtocolRequest<TOperation> {
	return { id, op, input } as ProtocolRequest<TOperation>;
}

function isObservationOperation(op: string): op is ObservationOperation {
	return observationOperations.has(op);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
