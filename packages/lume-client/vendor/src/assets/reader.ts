import type { AssetMetadata, AssetResolveResult, OperationMap } from "@repo/protocol";
import { DEFAULT_MAX_FRAME_BYTES } from "../connection/frames";

export type AssetResolver = (
	input: OperationMap["asset.resolve"]["input"],
) => Promise<AssetResolveResult>;
export type AssetReadInput = Omit<OperationMap["asset.resolve"]["input"], "range">;

export interface AssetReadOptions {
	readonly maxBytes: number;
	readonly signal?: AbortSignal;
	/** Match a smaller configured transport frame cap; defaults to the SDK frame cap. */
	readonly maxFrameBytes?: number;
}

function aborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Asset read aborted");
}

function malformed(): never {
	throw new Error("Invalid Asset range response");
}

function success(result: AssetResolveResult): Extract<AssetResolveResult, { ok: true }> {
	if (!result.ok) throw new Error(`Asset resolution failed: ${result.error.code}`);
	return result;
}

function metadata(asset: AssetMetadata, input: AssetReadInput): void {
	if (
		asset.v !== 1 ||
		asset.ref !== input.ref ||
		!asset.mediaType ||
		!Number.isSafeInteger(asset.byteLength) ||
		asset.byteLength < 0
	)
		malformed();
}

function decoded(
	result: Extract<AssetResolveResult, { ok: true }>,
	offset: number,
	length: number,
): Uint8Array {
	if (
		result.v !== 1 ||
		result.range.offset !== offset ||
		result.range.length !== length ||
		result.content.encoding !== "base64" ||
		result.content.mediaType !== result.asset.mediaType ||
		result.content.data.length !== 4 * Math.ceil(length / 3) ||
		!/^[A-Za-z0-9+/]*={0,2}$/.test(result.content.data)
	)
		malformed();
	let binary: string;
	try {
		binary = atob(result.content.data);
	} catch {
		return malformed();
	}
	if (binary.length !== length) malformed();
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Inspect immutable metadata under the current attachment, without retrieving content. */
export async function inspectAsset(
	resolve: AssetResolver,
	input: AssetReadInput,
	signal?: AbortSignal,
): Promise<AssetMetadata> {
	aborted(signal);
	const result = await resolve({ ...input, range: { offset: 0, length: 0 } });
	aborted(signal);
	const inspected = success(result);
	metadata(inspected.asset, input);
	decoded(inspected, 0, 0);
	return inspected.asset;
}

/**
 * Assemble admitted bytes through finite sequential ranges; never stores encoded responses.
 * Cancellation waits for the one finite request already issued, drops it, and issues no more.
 * A host can advertise a smaller resolve cap once; further failures remain failures, not retries.
 */
export async function readAssetBytes(
	resolve: AssetResolver,
	input: AssetReadInput,
	options: AssetReadOptions,
): Promise<{ readonly asset: AssetMetadata; readonly bytes: Uint8Array }> {
	const frameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
	if (
		!Number.isSafeInteger(options.maxBytes) ||
		options.maxBytes < 0 ||
		!Number.isSafeInteger(frameBytes) ||
		frameBytes <= 4_096
	)
		throw new Error("Invalid Asset read size or frame limit");
	const asset = await inspectAsset(resolve, input, options.signal);
	if (asset.byteLength > options.maxBytes) throw new Error("Asset exceeds allowed size");

	// Reserve JSON/metadata overhead before base64 expansion, including the maximum Asset name/ref.
	let chunkBytes = Math.min(256 * 1_024, Math.floor((frameBytes - 4_096) / 4) * 3);
	const bytes = new Uint8Array(asset.byteLength);
	let offset = 0;
	let adjusted = false;
	while (offset < bytes.byteLength) {
		aborted(options.signal);
		const length = Math.min(chunkBytes, bytes.byteLength - offset);
		const response = await resolve({ ...input, range: { offset, length } });
		aborted(options.signal);
		if (
			!response.ok &&
			response.error.code === "asset_too_large" &&
			!adjusted &&
			Number.isSafeInteger(response.error.maxBytes) &&
			response.error.maxBytes > 0 &&
			response.error.maxBytes < length
		) {
			chunkBytes = response.error.maxBytes;
			adjusted = true;
			continue;
		}
		const result = success(response);
		metadata(result.asset, input);
		if (result.asset.mediaType !== asset.mediaType || result.asset.byteLength !== asset.byteLength)
			malformed();
		bytes.set(decoded(result, offset, length), offset);
		offset += length;
	}
	return { asset, bytes };
}
