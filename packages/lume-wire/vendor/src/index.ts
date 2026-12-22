// The client protocol: frames derived from the Session API, the protocol version, the envelope
// checks and the framed connections that carry them (an in-process pair, byte streams, messages).
// The server's side is on `./serve`, stdio on `./stdio`, a server's URL on `./dial`. It loads only
// the data packages.

export type { SessionOp, SubmissionOp } from "@repo/session-model";
export {
	type CloseReason,
	type Connection,
	encodeFrame,
	FrameDecoder,
	FrameLimitError,
	HIGH_WATER_BYTES,
	jsonBytes,
	MAX_FRAME_BYTES,
	type MessageConnection,
	type MessageSocket,
	memoryPair,
	messageConnection,
	streamConnection,
	webSocketReason,
} from "./connection";
export { wireContracts, wireSchema } from "./contracts/catalog";
export type {
	OperationName,
	OperationRequest,
	OperationResponse,
	OperationValue,
	WireOperations,
} from "./contracts/operations";
export { type ParsedRequest, parseRequest, parseResponse } from "./envelope";
export {
	type Answer,
	type CancelFrame,
	type ClientFrame,
	type ClientOp,
	type ClientValue,
	clientAnswers,
	type ErrorBody,
	type ErrorCode,
	type ErrorDetail,
	type HelloFrame,
	protocolVersion,
	RemoteError,
	type Request,
	type Response,
	RunError,
	runFailureOf,
	type SessionFrame,
	type SessionValue,
	type SubmissionFrame,
	type SubmissionValue,
	sessionAnswers,
	submissionAnswers,
} from "./frames";
export {
	DEFAULT_WIRE_LIMITS,
	MAX_TIMER_DELAY_MS,
	type TransportLimits,
	type WireLimits,
	wireLimits,
} from "./limits";
