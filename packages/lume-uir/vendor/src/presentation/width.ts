/*
 * Terminal column widths without a runtime's measure, so frontends and extensions (`/remote list`
 * fitting its lines to a dialog) lay text out in any host. The rules are `Bun.stringWidth`'s, which
 * the product measured with before, and its tests compare the two over every code point: a grapheme's columns are the sum of its code
 * points', except that flags, keycaps, emoji with a skin tone or joiner, and variation selectors
 * decide the grapheme's width on their own. Escape sequences are not recognized: callers
 * measure display text, never terminal control sequences.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const MARK = /^[\p{Mn}\p{Me}]$/u;
const EMOJI = /^\p{Emoji}$/u;
const MODIFIER_BASE = /^\p{Emoji_Modifier_Base}$/u;
const PRINTABLE_ASCII = /^[ -~]*$/;

/** East Asian Wide (W) and Fullwidth (F) ranges of Unicode 17 `EastAsianWidth.txt`. */
const WIDE: readonly (readonly [number, number])[] = [
	[0x1100, 0x115f],
	[0x231a, 0x231b],
	[0x2329, 0x232a],
	[0x23e9, 0x23ec],
	[0x23f0, 0x23f0],
	[0x23f3, 0x23f3],
	[0x25fd, 0x25fe],
	[0x2614, 0x2615],
	[0x2630, 0x2637],
	[0x2648, 0x2653],
	[0x267f, 0x267f],
	[0x268a, 0x268f],
	[0x2693, 0x2693],
	[0x26a1, 0x26a1],
	[0x26aa, 0x26ab],
	[0x26bd, 0x26be],
	[0x26c4, 0x26c5],
	[0x26ce, 0x26ce],
	[0x26d4, 0x26d4],
	[0x26ea, 0x26ea],
	[0x26f2, 0x26f3],
	[0x26f5, 0x26f5],
	[0x26fa, 0x26fa],
	[0x26fd, 0x26fd],
	[0x2705, 0x2705],
	[0x270a, 0x270b],
	[0x2728, 0x2728],
	[0x274c, 0x274c],
	[0x274e, 0x274e],
	[0x2753, 0x2755],
	[0x2757, 0x2757],
	[0x2795, 0x2797],
	[0x27b0, 0x27b0],
	[0x27bf, 0x27bf],
	[0x2b1b, 0x2b1c],
	[0x2b50, 0x2b50],
	[0x2b55, 0x2b55],
	[0x2e80, 0x2e99],
	[0x2e9b, 0x2ef3],
	[0x2f00, 0x2fd5],
	[0x2ff0, 0x303e],
	[0x3041, 0x3096],
	[0x3099, 0x30ff],
	[0x3105, 0x312f],
	[0x3131, 0x318e],
	[0x3190, 0x31e5],
	[0x31ef, 0x321e],
	[0x3220, 0x3247],
	[0x3250, 0xa48c],
	[0xa490, 0xa4c6],
	[0xa960, 0xa97c],
	[0xac00, 0xd7a3],
	[0xf900, 0xfaff],
	[0xfe10, 0xfe19],
	[0xfe30, 0xfe52],
	[0xfe54, 0xfe66],
	[0xfe68, 0xfe6b],
	[0xff01, 0xff60],
	[0xffe0, 0xffe6],
	[0x16fe0, 0x16fe4],
	[0x16ff0, 0x16ff6],
	[0x17000, 0x18cd5],
	[0x18cff, 0x18d1e],
	[0x18d80, 0x18df2],
	[0x1aff0, 0x1aff3],
	[0x1aff5, 0x1affb],
	[0x1affd, 0x1affe],
	[0x1b000, 0x1b122],
	[0x1b132, 0x1b132],
	[0x1b150, 0x1b152],
	[0x1b155, 0x1b155],
	[0x1b164, 0x1b167],
	[0x1b170, 0x1b2fb],
	[0x1d300, 0x1d356],
	[0x1d360, 0x1d376],
	[0x1f004, 0x1f004],
	[0x1f0cf, 0x1f0cf],
	[0x1f18e, 0x1f18e],
	[0x1f191, 0x1f19a],
	[0x1f200, 0x1f202],
	[0x1f210, 0x1f23b],
	[0x1f240, 0x1f248],
	[0x1f250, 0x1f251],
	[0x1f260, 0x1f265],
	[0x1f300, 0x1f320],
	[0x1f32d, 0x1f335],
	[0x1f337, 0x1f37c],
	[0x1f37e, 0x1f393],
	[0x1f3a0, 0x1f3ca],
	[0x1f3cf, 0x1f3d3],
	[0x1f3e0, 0x1f3f0],
	[0x1f3f4, 0x1f3f4],
	[0x1f3f8, 0x1f43e],
	[0x1f440, 0x1f440],
	[0x1f442, 0x1f4fc],
	[0x1f4ff, 0x1f53d],
	[0x1f54b, 0x1f54e],
	[0x1f550, 0x1f567],
	[0x1f57a, 0x1f57a],
	[0x1f595, 0x1f596],
	[0x1f5a4, 0x1f5a4],
	[0x1f5fb, 0x1f64f],
	[0x1f680, 0x1f6c5],
	[0x1f6cc, 0x1f6cc],
	[0x1f6d0, 0x1f6d2],
	[0x1f6d5, 0x1f6d8],
	[0x1f6dc, 0x1f6df],
	[0x1f6eb, 0x1f6ec],
	[0x1f6f4, 0x1f6fc],
	[0x1f7e0, 0x1f7eb],
	[0x1f7f0, 0x1f7f0],
	[0x1f90c, 0x1f93a],
	[0x1f93c, 0x1f945],
	[0x1f947, 0x1f9ff],
	[0x1fa70, 0x1fa7c],
	[0x1fa80, 0x1fa8a],
	[0x1fa8e, 0x1fac6],
	[0x1fac8, 0x1fac8],
	[0x1facd, 0x1fadc],
	[0x1fadf, 0x1faea],
	[0x1faef, 0x1faf8],
	[0x20000, 0x2fffd],
	[0x30000, 0x3fffd],
];

function isWide(codePoint: number): boolean {
	let low = 0;
	let high = WIDE.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		const [first, last] = WIDE[middle] ?? [0, -1];
		if (codePoint < first) high = middle;
		else if (codePoint > last) low = middle + 1;
		else return true;
	}
	return false;
}

/** Inclusive code point ranges that take no column besides the marks `MARK` matches. */
const ZERO_WIDTH: readonly (readonly [number, number])[] = [
	[0x00, 0x1f],
	[0x7f, 0x9f],
	[0xad, 0xad],
	// Prepended concatenation marks and the Arabic letter mark.
	[0x600, 0x605],
	[0x61c, 0x61c],
	[0x6dd, 0x6dd],
	[0x70f, 0x70f],
	[0x8e2, 0x8e2],
	// Hangul jungseong and jongseong: a conjoining syllable's two columns belong to its consonant.
	[0x1160, 0x11ff],
	[0x180b, 0x180f],
	// Blocks reserved for combining marks, unassigned tails included.
	[0x1ab0, 0x1aff],
	[0x200b, 0x200f],
	[0x202a, 0x202e],
	[0x2060, 0x206f],
	[0x20d0, 0x20ff],
	[0xd7b0, 0xd7ff],
	[0xd800, 0xdfff],
	[0xfeff, 0xfeff],
	[0x1bca0, 0x1bca3],
	[0x1d173, 0x1d17a],
	[0xe0000, 0xe007f],
];

/**
 * Indic vowel signs, spacing ones included, so a consonant and its vowel sign take one column:
 * offsets within each 128-code-point script block from Devanagari to Malayalam.
 */
function isIndicVowelSign(codePoint: number): boolean {
	if (codePoint < 0x900 || codePoint > 0xd4f) return false;
	const offset = codePoint & 0x7f;
	return (
		offset <= 0x02 ||
		(offset >= 0x3a && offset <= 0x4d && offset !== 0x3d) ||
		(offset >= 0x51 && offset <= 0x57) ||
		offset === 0x62 ||
		offset === 0x63
	);
}

function isZeroWidth(codePoint: number, character: string): boolean {
	return (
		ZERO_WIDTH.some(([first, last]) => codePoint >= first && codePoint <= last) ||
		MARK.test(character) ||
		isIndicVowelSign(codePoint)
	);
}

/** The columns one code point takes on its own; East Asian ambiguous characters take one. */
function codePointColumns(codePoint: number, character: string): number {
	if (isZeroWidth(codePoint, character)) return 0;
	return isWide(codePoint) ? 2 : 1;
}

/**
 * Whether the code point has the Emoji property and can start an emoji grapheme. Below U+203C
 * and from U+2C00 to U+1EFFF only digits, `#`, `*`, `©` and `®` have it, and those widen only
 * as a keycap or under VS16.
 */
function isEmojiBase(codePoint: number, character: string): boolean {
	if (codePoint < 0x203c || (codePoint >= 0x2c00 && codePoint < 0x1f000)) return false;
	return EMOJI.test(character);
}

const isRegionalIndicator = (codePoint: number) => codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
const isSkinTone = (codePoint: number) => codePoint >= 0x1f3fb && codePoint <= 0x1f3ff;

/** The columns one grapheme takes. */
function graphemeColumns(grapheme: string): number {
	const characters = [...grapheme];
	const [first = ""] = characters;
	const base = first.codePointAt(0) ?? 0;
	const baseColumns = codePointColumns(base, first);
	const codePoints = characters.map((character) => character.codePointAt(0) ?? 0);
	const has = (test: (codePoint: number) => boolean) => codePoints.some(test);

	if (has(isRegionalIndicator)) return codePoints.length >= 2 ? 2 : 1;
	if (has((codePoint) => codePoint === 0x20e3)) return 2;
	if (isEmojiBase(base, first) && has((codePoint) => isSkinTone(codePoint) || codePoint === 0x200d))
		return 2;

	// Bun ignores a variation selector that starts a unit: it selects nothing.
	const selectors = codePoints.slice(1);
	const vs15 = selectors.includes(0xfe0e);
	const vs16 = selectors.includes(0xfe0f);
	if (vs15 || vs16) {
		const emoji = isEmojiBase(base, first) || base === 0xa9 || base === 0xae;
		return baseColumns === 2 || (vs16 && emoji) ? 2 : baseColumns;
	}

	let total = 0;
	for (const [index, character] of characters.entries())
		total += codePointColumns(codePoints[index] ?? 0, character);
	return total;
}

/** The whole graphemes of `text`, in order; a cut between two never splits a user-perceived character. */
export function graphemes(text: string): string[] {
	return [...segmenter.segment(text)].map(({ segment }) => segment);
}

/**
 * The units `Bun.stringWidth` measures: graphemes, split where Bun ends a grapheme that
 * `Intl.Segmenter` continues (`bunBreaksBefore`). Only measuring uses these units; cutting
 * text at them would leave a skin tone detached from its character.
 */
function measuredUnits(text: string): string[] {
	const result: string[] = [];
	for (const segment of graphemes(text)) {
		let start = 0;
		let offset = 0;
		let previous = "";
		for (const character of segment) {
			if (offset > 0 && bunBreaksBefore(previous, character)) {
				result.push(segment.slice(start, offset));
				start = offset;
			}
			previous = character;
			offset += character.length;
		}
		result.push(segment.slice(start));
	}
	return result;
}

/**
 * BMP code points Bun's SIMD kernel counts in bulk (Latin, Greek and Cyrillic letters, kana, CJK,
 * Hangul syllables, fullwidth forms). Bun starts a new unit at each of them, even after a prepended
 * mark or a Hangul leading consonant that `Intl.Segmenter` joins to it.
 */
const BULK: readonly (readonly [number, number])[] = [
	[0x20, 0x7e],
	[0xa0, 0xa8],
	[0xaa, 0xac],
	[0xaf, 0x2ff],
	[0x370, 0x482],
	[0x48a, 0x52f],
	[0x3041, 0x3096],
	[0x309b, 0x30ff],
	[0x3400, 0x4dbf],
	[0x4e00, 0x9fff],
	[0xac00, 0xd7a3],
	[0xff01, 0xff60],
];

/** Code points with Grapheme_Cluster_Break=Prepend, such as the prepended concatenation marks. */
const PREPEND: readonly (readonly [number, number])[] = [
	[0x600, 0x605],
	[0x6dd, 0x6dd],
	[0x70f, 0x70f],
	[0x890, 0x891],
	[0x8e2, 0x8e2],
	[0xd4e, 0xd4e],
	[0x110bd, 0x110bd],
	[0x110cd, 0x110cd],
	[0x111c2, 0x111c3],
	[0x113d1, 0x113d1],
	[0x1193f, 0x1193f],
	[0x11941, 0x11941],
	[0x11a84, 0x11a89],
	[0x11d46, 0x11d46],
	[0x11f02, 0x11f02],
];

const within = (ranges: readonly (readonly [number, number])[], codePoint: number) =>
	ranges.some(([first, last]) => codePoint >= first && codePoint <= last);

/**
 * Whether `Bun.stringWidth` starts a new unit at `character` inside one `Intl.Segmenter` grapheme:
 * at a bulk-counted code point, and at a skin tone that follows neither an emoji modifier base nor
 * a prepended mark.
 */
function bunBreaksBefore(previous: string, character: string): boolean {
	const codePoint = character.codePointAt(0) ?? 0;
	if (within(BULK, codePoint)) return true;
	if (!isSkinTone(codePoint)) return false;
	return !MODIFIER_BASE.test(previous) && !within(PREPEND, previous.codePointAt(0) ?? 0);
}

/** The terminal columns `text` takes. */
export function columns(text: string): number {
	// Printable ASCII takes a column per character, and one code point is its own grapheme: both
	// skip segmenting, which dominates measuring short text such as one grapheme.
	if (PRINTABLE_ASCII.test(text)) return text.length;
	const first = text.codePointAt(0) ?? 0;
	if (text.length === (first > 0xffff ? 2 : 1)) return graphemeColumns(text);

	let total = 0;
	for (const unit of measuredUnits(text)) total += graphemeColumns(unit);
	return total;
}
