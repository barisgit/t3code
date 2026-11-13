import { COLORS, type Color } from "./types";

// Red reads as failure, so a colour picked for a name never is.
const NAME_COLORS = COLORS.filter((color) => color !== "red");

/**
 * A stable colour for a name, for things that have no colour of their own: the same name always
 * gets the same colour, in every client and process. Never `red`.
 */
export function nameColor(name: string): Color {
	// FNV-1a over UTF-16 code units: tiny, stable, and spreads short similar names.
	let hash = 0x811c9dc5;
	for (let index = 0; index < name.length; index += 1) {
		hash ^= name.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return NAME_COLORS[hash % NAME_COLORS.length] as Color;
}

/**
 * The colour a named thing is drawn in: its own when it declares one, else {@link nameColor} of its
 * name. Every surface that draws such a name goes through this, so they agree on the fallback.
 */
export function displayColor(subject: { readonly name: string; readonly color?: Color }): Color {
	return subject.color ?? nameColor(subject.name);
}
