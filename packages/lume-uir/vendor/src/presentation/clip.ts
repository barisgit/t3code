/** Bytes `char` (one code point) takes in the view's JSON: escapes and UTF-8 both count. */
function jsonBytes(char: string): number {
	const code = char.codePointAt(0) ?? 0;
	if (code < 0x80) return JSON.stringify(char).length - 2;
	if (code < 0x800) return 2;
	// A lone surrogate is written as a \uXXXX escape.
	if (code >= 0xd800 && code <= 0xdfff) return 6;
	return code < 0x10000 ? 3 : 4;
}

/**
 * `text` cut to at most `maxBytes` of JSON-encoded size, plus the `…` that marks a cut.
 *
 * Views publish under a byte bound measured on their JSON (`publishView`), so a view that shows
 * unbounded text clips it with this measure rather than by string length.
 */
export function clipText(text: string, maxBytes: number): string {
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		bytes += jsonBytes(char);
		if (bytes > maxBytes) return `${text.slice(0, end)}…`;
		end += char.length;
	}
	return text;
}
