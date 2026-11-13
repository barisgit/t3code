/** The versioned semantic renderer of a filesystem path a client may shorten to fit. */
export const PATH_RENDERER = "uir.path.v1" as const;

/** The longest path `uir.path.v1` carries, in UTF-16 code units. */
const PATH_MAX = 4096;

/**
 * The path a `uir.path.v1` node carries, or `undefined` for any other node or malformed data:
 * not a non-empty string of at most 4096 code units without control characters.
 */
export function decodePath(node: unknown): string | undefined {
	if (typeof node !== "object" || node === null) return undefined;
	if (!("kind" in node) || node.kind !== "semantic") return undefined;
	if (!("renderer" in node) || node.renderer !== PATH_RENDERER) return undefined;
	if (!("data" in node) || typeof node.data !== "object" || node.data === null) return undefined;
	if (!("path" in node.data)) return undefined;

	const { path } = node.data;
	if (typeof path !== "string" || path === "" || path.length > PATH_MAX) return undefined;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: A terminal must not draw control data.
	return /[\u0000-\u001f\u007f-\u009f]/u.test(path) ? undefined : path;
}
