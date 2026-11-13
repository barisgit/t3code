/**
 * Where a follow-up step sits below its command, as breadcrumb segments, outermost first:
 * `["anthropic", "API key"]` under the command titled `Login`. Frontends show the segments
 * after the command title (for example `Login › anthropic › API key`). Presentation only and
 * never secret; see `isCommandStepTitle` for the bounds.
 */
export type CommandStepTitle = readonly string[];

export const COMMAND_STEP_TITLE_BOUNDS = { maxSegments: 4, maxSegmentLength: 80 } as const;

// Control characters and the Unicode line and paragraph separators all break a single line.
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** One non-blank, single-line string of at most 80 UTF-16 code units and no control or separator characters. */
function isHeaderText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= COMMAND_STEP_TITLE_BOUNDS.maxSegmentLength &&
		!UNPRINTABLE.test(value)
	);
}

/** One to four non-blank, single-line segments of at most 80 UTF-16 code units, no controls. */
export function isCommandStepTitle(value: unknown): value is CommandStepTitle {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.length <= COMMAND_STEP_TITLE_BOUNDS.maxSegments &&
		value.every(isHeaderText)
	);
}

/**
 * What a client draws on a window's header line: the breadcrumb `title` below the command title
 * and an `aside` naming a count or scope (`6 accounts`), shown apart from the title. At least one
 * is present. Presentation only: it never carries secrets or authority, and a count belongs in
 * the aside, not in a title segment.
 */
export interface UiWindowHeader {
	readonly title?: CommandStepTitle;
	readonly aside?: string;
}

/** A header of one or both fields, each within the bounds of a title segment, and no others. */
export function isUiWindowHeader(value: unknown): value is UiWindowHeader {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;

	const keys = Object.keys(value);
	if (keys.length === 0 || keys.some((key) => key !== "title" && key !== "aside")) return false;

	const { title, aside } = value as { title?: unknown; aside?: unknown };
	return (
		(title === undefined || isCommandStepTitle(title)) &&
		(aside === undefined || isHeaderText(aside)) &&
		(title !== undefined || aside !== undefined)
	);
}
