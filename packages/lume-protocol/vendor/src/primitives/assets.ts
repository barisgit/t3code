import type { EncodedBinary } from "./values";

export type AssetRef = `asset://${string}`;

export const ASSET_REF_MAX_BYTES = 256;
export const ASSET_NAME_MAX_BYTES = 512;
export const ASSET_MEDIA_TYPE_MAX_BYTES = 128;
export const ASSET_INLINE_MAX_BYTES = 4 * 1_024 * 1_024;

export interface AssetScope {
	readonly v: 1;
	readonly attachmentId: string;
}

export interface AssetMetadata {
	readonly v: 1;
	readonly ref: AssetRef;
	readonly name?: string;
	readonly byteLength: number;
	readonly declaredMediaType?: string;
	readonly mediaType: string;
}

/** Initial bounded transfer shape; later transfer kinds can be added without changing Asset identity. */
export interface InlineAssetSource {
	readonly v: 1;
	readonly type: "inline";
	readonly content: EncodedBinary;
	readonly name?: string;
}

export interface AssetRange {
	readonly offset?: number;
	readonly length?: number;
}

export type AssetFailure =
	| { readonly v: 1; readonly code: "asset_forbidden" }
	| { readonly v: 1; readonly code: "asset_not_found" }
	| { readonly v: 1; readonly code: "asset_unavailable" }
	| { readonly v: 1; readonly code: "asset_invalid_mime"; readonly mediaType: string }
	| { readonly v: 1; readonly code: "asset_too_large"; readonly maxBytes: number }
	| { readonly v: 1; readonly code: "asset_mime_mismatch"; readonly mediaType: string }
	| { readonly v: 1; readonly code: "asset_size_mismatch"; readonly byteLength: number }
	| { readonly v: 1; readonly code: "asset_ingest_failed"; readonly message: string };

export type AssetIngestResult =
	| { readonly v: 1; readonly ok: true; readonly asset: AssetMetadata }
	| { readonly v: 1; readonly ok: false; readonly error: AssetFailure };

export type AssetResolveResult =
	| {
			readonly v: 1;
			readonly ok: true;
			readonly asset: AssetMetadata;
			readonly range: { readonly offset: number; readonly length: number };
			readonly content: EncodedBinary;
	  }
	| { readonly v: 1; readonly ok: false; readonly error: AssetFailure };

/**
 * One part of a materialized message as a model received it. Text is verbatim; an image or file
 * keeps only its facts, never its bytes.
 */
export type MaterializedInputPart =
	| { readonly type: "text"; readonly text: string }
	| {
			readonly type: "image" | "file";
			readonly mediaType?: string;
			/** Absent when the part carried no bytes, such as a URL. */
			readonly byteLength?: number;
			readonly name?: string;
	  };

/**
 * Facts-only request receipt. Version 1 is replacement user content; version 2 distinguishes
 * user replacement from tool projection and keeps any following user message separate.
 */
export type MaterializedInput =
	| { readonly v: 1; readonly content: string | readonly MaterializedInputPart[] }
	| {
			readonly v: 2;
			readonly role: "user";
			readonly content: string | readonly MaterializedInputPart[];
	  }
	| {
			readonly v: 2;
			readonly role: "tool";
			readonly content: readonly {
				readonly type: "tool-result";
				readonly toolCallId: string;
				readonly toolName: string;
				/** JSON output values are serialized text; content outputs retain media facts only. */
				readonly output: {
					readonly type: string;
					readonly value: string | readonly MaterializedInputPart[];
				};
			}[];
			readonly afterToolResults?: {
				readonly sourceEntryIds: readonly string[];
				readonly content: string | readonly MaterializedInputPart[];
			};
	  };

export interface AssetInputPart {
	readonly v: 1;
	readonly type: "asset";
	readonly ref: AssetRef;
	readonly mediaType: string;
	readonly name?: string;
	readonly byteLength?: number;
}
