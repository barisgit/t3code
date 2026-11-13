import { isJsonValue, type JsonValue } from "./json";

export type JsonProtocolValue = {
	readonly type: "json";
	readonly value: JsonValue;
};

export type UnavailableValue = {
	readonly type: "unavailable";
	readonly reason: string;
};

export type TruncatedValue = {
	readonly type: "truncated";
	readonly reason: string;
	readonly originalSize?: number;
	/** Display-only prefix, not a complete JSON value. */
	readonly preview?: string;
	/** UTF-8 bytes omitted from the preview source representation. */
	readonly omittedBytes?: number;
};

/** A JSON value after boundary adaptation, including explicit loss markers. */
export type ProtocolValue = JsonProtocolValue | UnavailableValue | TruncatedValue;

/** `value` as a JSON protocol value, or the unavailable marker when JSON cannot represent it. */
export function jsonProtocolValue(value: unknown): JsonProtocolValue | UnavailableValue {
	return isJsonValue(value)
		? { type: "json", value }
		: { type: "unavailable", reason: "not representable as JSON" };
}

export interface EncodedBinary {
	readonly encoding: "base64";
	readonly mediaType: string;
	readonly data: string;
}
