import type { ProtocolError } from "../operations/errors";

/**
 * Wire frames shared by every encoded transport and the in-process port
 * transport. One client request frame; server frames correlate by request id.
 * Streaming operations acknowledge with `open`, deliver `ev` envelopes, and
 * terminate with `end` carrying the typed completion result.
 */
export type ClientFrame = {
	readonly t: "req";
	readonly id: string;
	readonly op: string;
	readonly input: unknown;
};

export type ServerFrame =
	| { readonly t: "res"; readonly id: string; readonly result: unknown }
	| { readonly t: "err"; readonly id: string; readonly error: ProtocolError }
	| { readonly t: "open"; readonly id: string }
	| { readonly t: "ev"; readonly id: string; readonly envelope: unknown }
	| { readonly t: "end"; readonly id: string; readonly result: unknown };

export type Frame = ClientFrame | ServerFrame;
