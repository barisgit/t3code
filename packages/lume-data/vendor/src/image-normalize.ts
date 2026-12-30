import { ASSET_INLINE_MAX_BYTES } from "./assets";
import {
	detectImageType,
	type ImageMediaType,
	type ImageSize,
	imageExtension,
	probeImageSize,
} from "./media";

/**
 * Fits images within what a request can carry: at most {@link MAX_IMAGE_SIDE} px on the long
 * side and at most the inline asset cap. Small images keep their bytes and need no external
 * tool; only larger ones go through an injected resizer, so this module does no IO.
 */

export const MAX_IMAGE_SIDE = 2_000;

export type ShrinkFormat = "png" | "jpeg";

export interface ShrinkRequest {
	readonly bytes: Uint8Array;
	readonly mediaType: ImageMediaType;
	readonly format: ShrinkFormat;
	/** Fit within `MAX_IMAGE_SIDE`; false only re-encodes, since images are never enlarged. */
	readonly downscale: boolean;
	/** Stops the resizer; the result is then an error the caller discards. */
	readonly signal?: AbortSignal;
}

export type ShrinkResult =
	| { readonly kind: "shrunk"; readonly bytes: Uint8Array }
	/** No resizer is installed. */
	| { readonly kind: "unavailable" }
	| { readonly kind: "error"; readonly message: string };

/** Re-encodes and optionally downscales one image; `createImageShrinker` of `@repo/sandbox` is one. */
export type ShrinkImage = (request: ShrinkRequest) => Promise<ShrinkResult>;

/** An image ready to attach, or why it cannot be; `message` is short and user-facing. */
export type NormalizedImage =
	| {
			readonly kind: "image";
			readonly bytes: Uint8Array;
			readonly mediaType: ImageMediaType;
			readonly name: string;
	  }
	| { readonly kind: "error"; readonly message: string };

const FORMAT_TYPES: Readonly<Record<ShrinkFormat, ImageMediaType>> = {
	png: "image/png",
	jpeg: "image/jpeg",
};

const MAX_MEBIBYTES = ASSET_INLINE_MAX_BYTES / 1_024 / 1_024;

function fits(size: ImageSize): boolean {
	return Math.max(size.width, size.height) <= MAX_IMAGE_SIDE;
}

function error(message: string): NormalizedImage {
	return { kind: "error", message };
}

function resizerMissing(size: ImageSize | undefined, byteLength: number): string {
	if (size === undefined) return "Image size could not be read; install ImageMagick to shrink it.";
	if (!fits(size)) {
		return `Image is ${size.width}×${size.height} px; install ImageMagick to shrink images larger than ${MAX_IMAGE_SIDE} px.`;
	}
	if (byteLength > ASSET_INLINE_MAX_BYTES) {
		return `Image is larger than ${MAX_MEBIBYTES} MiB; install ImageMagick to shrink it.`;
	}
	return "Image must be converted to PNG; install ImageMagick to convert it.";
}

/** `name` with its extension replaced by the conventional one for `mediaType`. */
function renamed(name: string, mediaType: ImageMediaType): string {
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	return `${stem}${imageExtension(mediaType)}`;
}

/**
 * The image ready to attach, or why it cannot be. GIF and WebP become PNG whenever they are
 * re-encoded, and an animation keeps its first frame; `reencode` forces that even for an image
 * that already fits. `name` keeps its stem; its extension changes only when the image is
 * re-encoded in another format. The same bytes and resizer give the same result. `signal`
 * reaches the resizer, and no further resize starts once it aborts.
 */
export async function normalizeImage(
	bytes: Uint8Array,
	mediaType: ImageMediaType,
	name: string,
	shrink: ShrinkImage,
	options: { readonly reencode?: boolean; readonly signal?: AbortSignal } = {},
): Promise<NormalizedImage> {
	const { signal } = options;
	const size = probeImageSize(bytes, mediaType);
	const small = size !== undefined && fits(size) && bytes.byteLength <= ASSET_INLINE_MAX_BYTES;
	if (small && options.reencode !== true) {
		return { kind: "image", bytes, mediaType, name };
	}

	const downscale = size === undefined || !fits(size);
	const shrinkTo = async (format: ShrinkFormat): Promise<Uint8Array | NormalizedImage> => {
		if (signal?.aborted === true) return error("Shrinking the image was cancelled.");
		const result = await shrink({
			bytes,
			mediaType,
			format,
			downscale,
			...(signal === undefined ? {} : { signal }),
		});
		if (result.kind === "unavailable") return error(resizerMissing(size, bytes.byteLength));
		if (result.kind === "error") return error(result.message);

		// Check the resizer's output like any other input before declaring its type.
		const shrunkSize =
			detectImageType(result.bytes) === FORMAT_TYPES[format]
				? probeImageSize(result.bytes, FORMAT_TYPES[format])
				: undefined;
		if (shrunkSize === undefined || !fits(shrunkSize)) return error("Shrinking the image failed.");
		return result.bytes;
	};

	// GIF and WebP become PNG so that every resizer can write them; JPEG stays JPEG.
	let format: ShrinkFormat = mediaType === "image/jpeg" ? "jpeg" : "png";
	let shrunk = await shrinkTo(format);
	if (!(shrunk instanceof Uint8Array)) return shrunk;

	if (shrunk.byteLength > ASSET_INLINE_MAX_BYTES && format === "png") {
		format = "jpeg";
		shrunk = await shrinkTo(format);
		if (!(shrunk instanceof Uint8Array)) return shrunk;
	}
	if (shrunk.byteLength > ASSET_INLINE_MAX_BYTES) {
		return error("Image is too large to attach even after shrinking.");
	}

	const outputType = FORMAT_TYPES[format];
	return {
		kind: "image",
		bytes: shrunk,
		mediaType: outputType,
		name: outputType === mediaType ? name : renamed(name, outputType),
	};
}
