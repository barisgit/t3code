/**
 * Media identification by content. Every function here reads bytes only: a file extension or a
 * declared type never decides what the bytes are, so a renamed or mislabeled file cannot reach a
 * model as the wrong media.
 */

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface ImageSize {
	readonly width: number;
	readonly height: number;
}

/** The media families a model may accept natively. */
export type MediaKind = "image" | "pdf" | "audio" | "video";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function startsWith(bytes: Uint8Array, offset: number, expected: readonly number[] | string) {
	const values =
		typeof expected === "string" ? [...expected].map((char) => char.charCodeAt(0)) : expected;
	if (bytes.length < offset + values.length) return false;
	return values.every((value, index) => bytes[offset + index] === value);
}

/** The image type from magic bytes, for the four formats requests can carry. */
export function detectImageType(bytes: Uint8Array): ImageMediaType | undefined {
	if (startsWith(bytes, 0, PNG_SIGNATURE)) return "image/png";
	if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
	if (startsWith(bytes, 0, "GIF87a") || startsWith(bytes, 0, "GIF89a")) return "image/gif";
	if (startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WEBP")) return "image/webp";
	return undefined;
}

/** ISO base media brands by the type they announce; other brands stay unidentified. */
const FTYP_BRANDS: Readonly<Record<string, string>> = {
	"M4A ": "audio/mp4",
	"M4B ": "audio/mp4",
	"qt  ": "video/quicktime",
	"M4V ": "video/mp4",
	isom: "video/mp4",
	iso2: "video/mp4",
	iso4: "video/mp4",
	iso5: "video/mp4",
	iso6: "video/mp4",
	mp41: "video/mp4",
	mp42: "video/mp4",
	avc1: "video/mp4",
	dash: "video/mp4",
	"3gp4": "video/3gpp",
	"3gp5": "video/3gpp",
	"3gp6": "video/3gpp",
};

function sniffAudioVideo(bytes: Uint8Array): string | undefined {
	if (startsWith(bytes, 4, "ftyp") && bytes.length >= 12) {
		const brand = String.fromCharCode(...bytes.subarray(8, 12));
		return FTYP_BRANDS[brand];
	}
	if (startsWith(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
	if (startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WAVE")) return "audio/wav";
	if (startsWith(bytes, 0, "OggS")) return "audio/ogg";
	if (startsWith(bytes, 0, "fLaC")) return "audio/flac";
	if (startsWith(bytes, 0, "ID3")) return "audio/mpeg";

	// Bare MPEG frames start with an 11-bit sync word. ADTS AAC has layer bits 00; MP3 does not.
	const second = bytes[1] ?? 0;
	if (bytes[0] === 0xff && (second & 0xf6) === 0xf0) return "audio/aac";
	if (bytes[0] === 0xff && (second & 0xe0) === 0xe0 && (second & 0x06) !== 0) return "audio/mpeg";
	return undefined;
}

/**
 * The media type of an image, PDF, audio, or video file from its leading bytes, or `undefined`
 * when the bytes are not recognized media.
 */
export function sniffMediaType(bytes: Uint8Array): string | undefined {
	return (
		detectImageType(bytes) ??
		(startsWith(bytes, 0, "%PDF-") ? "application/pdf" : undefined) ??
		sniffAudioVideo(bytes)
	);
}

/** The family a media type belongs to, or `undefined` for anything a model cannot take natively. */
export function mediaKind(mediaType: string): MediaKind | undefined {
	if (mediaType === "application/pdf") return "pdf";
	const family = mediaType.split("/")[0];
	return family === "image" || family === "audio" || family === "video" ? family : undefined;
}

/** True for a media type whose bytes are text: `text/*`, JSON, XML, YAML and `+json`/`+xml` types. */
export function isTextMediaType(mediaType: string): boolean {
	const type = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
	return (
		type.startsWith("text/") ||
		/\+(json|xml)$/.test(type) ||
		["application/json", "application/xml", "application/yaml", "application/x-yaml"].includes(type)
	);
}

const IMAGE_EXTENSIONS: Readonly<Record<ImageMediaType, string>> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

/** The conventional file extension, with its dot, for naming images that have no name. */
export function imageExtension(mediaType: ImageMediaType): string {
	return IMAGE_EXTENSIONS[mediaType];
}

/** True when `mediaType` is one of the image types {@link probeImageSize} reads. */
export function isImageMediaType(mediaType: string): mediaType is ImageMediaType {
	return (
		mediaType === "image/png" ||
		mediaType === "image/jpeg" ||
		mediaType === "image/gif" ||
		mediaType === "image/webp"
	);
}

/**
 * Dimensions read from the header only. `undefined` for a truncated or malformed header; callers
 * must never treat an unknown size as small.
 */
export function probeImageSize(
	bytes: Uint8Array,
	mediaType: ImageMediaType,
): ImageSize | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const size = probe(bytes, view, mediaType);
	if (size === undefined || size.width <= 0 || size.height <= 0) return undefined;
	return size;
}

/**
 * What is wrong with a PNG's chunk structure, as a phrase to follow "the PNG", such as
 * `is truncated (no IEND)`; `undefined` for a file that is whole. A copy that stopped early keeps
 * a valid header, so the dimension probe accepts it while a decoder refuses it. Checksums and
 * pixel data are not checked.
 */
export function pngDefect(bytes: Uint8Array): string | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (!startsWith(bytes, 0, PNG_SIGNATURE)) return "has no PNG signature";

	let hasImageData = false;
	let offset = PNG_SIGNATURE.length;
	// Each chunk is length, type, data and a 4-byte checksum; a chunk is whole only with all four.
	while (offset + 12 <= bytes.length) {
		const length = view.getUint32(offset);
		if (offset + 12 + length > bytes.length) break;
		if (startsWith(bytes, offset + 4, "IDAT")) hasImageData = true;
		if (startsWith(bytes, offset + 4, "IEND")) {
			return hasImageData ? undefined : "has no image data (no IDAT)";
		}
		offset += 12 + length;
	}
	return "is truncated (no IEND)";
}

/** How far from the end a PDF's `%%EOF` may sit: readers look in the last KB, and files carry padding. */
const PDF_TRAILER_WINDOW = 2_048;

/**
 * What is wrong with a PDF's structure, as a phrase to follow "the PDF", such as
 * `is truncated (no %%EOF)`; `undefined` for a file that is whole. A download that stopped at a
 * byte limit keeps its `%PDF-` header, so media sniffing accepts it while a provider refuses it.
 * Cross-reference tables and objects are not checked.
 */
export function pdfDefect(bytes: Uint8Array): string | undefined {
	if (!startsWith(bytes, 0, "%PDF-")) return "has no %PDF- header";

	const tail = bytes.subarray(Math.max(0, bytes.length - PDF_TRAILER_WINDOW));
	for (let at = tail.length - 5; at >= 0; at--) {
		if (startsWith(tail, at, "%%EOF")) return undefined;
	}
	return "is truncated (no %%EOF)";
}

function probe(bytes: Uint8Array, view: DataView, mediaType: ImageMediaType) {
	if (mediaType === "image/png") {
		if (bytes.length < 24 || !startsWith(bytes, 12, "IHDR")) return undefined;
		return { width: view.getUint32(16), height: view.getUint32(20) };
	}
	if (mediaType === "image/gif") {
		if (bytes.length < 10) return undefined;
		return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
	}
	if (mediaType === "image/webp") return probeWebp(bytes, view);
	return probeJpeg(bytes, view);
}

function probeWebp(bytes: Uint8Array, view: DataView): ImageSize | undefined {
	if (startsWith(bytes, 12, "VP8 ")) {
		// Lossy: a 3-byte frame tag, the start code, then 14-bit width and height.
		if (bytes.length < 30 || !startsWith(bytes, 23, [0x9d, 0x01, 0x2a])) return undefined;
		return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
	}
	if (startsWith(bytes, 12, "VP8L")) {
		// Lossless: a signature byte, then width - 1 and height - 1 packed as 14 bits each.
		if (bytes.length < 25 || bytes[20] !== 0x2f) return undefined;
		const bits = view.getUint32(21, true);
		return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
	}
	if (startsWith(bytes, 12, "VP8X")) {
		// Extended: canvas width - 1 and height - 1 as 24-bit little-endian values.
		if (bytes.length < 30) return undefined;
		const uint24 = (offset: number) =>
			view.getUint16(offset, true) + (view.getUint8(offset + 2) << 16);
		return { width: uint24(24) + 1, height: uint24(27) + 1 };
	}
	return undefined;
}

/** Walks the marker segments up to the first start-of-frame, which holds the dimensions. */
function probeJpeg(bytes: Uint8Array, view: DataView): ImageSize | undefined {
	let offset = 2;
	while (offset + 4 <= bytes.length) {
		if (bytes[offset] !== 0xff) return undefined;
		const marker = bytes[offset + 1] ?? 0;

		// Fill bytes and markers without a length field.
		if (marker === 0xff) {
			offset += 1;
			continue;
		}
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			offset += 2;
			continue;
		}
		// End of image or start of scan before any frame header.
		if (marker === 0xd9 || marker === 0xda) return undefined;

		const length = view.getUint16(offset + 2);
		const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
		if (isFrame) {
			if (offset + 9 > bytes.length) return undefined;
			return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
		}
		if (length < 2) return undefined;
		offset += 2 + length;
	}
	return undefined;
}

/** `512 B`, `2.0 KB`, `340 KB`, `1.2 MB`: 1024-based, one decimal below ten units. */
export function formatByteSize(byteLength: number): string {
	if (byteLength < 1_024) return `${byteLength} B`;
	const units = ["KB", "MB", "GB"] as const;
	let value = byteLength / 1_024;
	let unit = 0;
	while (value >= 1_024 && unit < units.length - 1) {
		value /= 1_024;
		unit += 1;
	}
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export interface MediaDescription {
	readonly mediaType: string;
	/** Unknown for some stored references; the description then omits the size. */
	readonly byteLength?: number;
	readonly size?: ImageSize;
}

/**
 * The one-line description models and people see in place of media bytes, such as
 * `image (png, 1200x800, 340 KB)` or `pdf (1.2 MB)`. Deterministic for the same input, so a
 * description in a prompt never breaks the provider's prompt cache.
 */
export function describeMedia(media: MediaDescription): string {
	const kind = mediaKind(media.mediaType);
	const facts: string[] = [];
	if (kind !== "pdf") facts.push(media.mediaType.split("/")[1] ?? media.mediaType);
	if (media.size !== undefined) facts.push(`${media.size.width}x${media.size.height}`);
	if (media.byteLength !== undefined) facts.push(formatByteSize(media.byteLength));
	const name = kind ?? "file";
	return facts.length === 0 ? name : `${name} (${facts.join(", ")})`;
}
