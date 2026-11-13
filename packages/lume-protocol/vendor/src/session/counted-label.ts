/**
 * A count with its declarer's noun phrase in both numbers. A client shows `<count> <one>` when
 * `count` is 1 and `<count> <other>` otherwise, so the declarer owns the wording and no client
 * interprets a reason. Labels for the same reason add by `count`; the merged label keeps the forms
 * of its first contributor. Needs-you entries and turn waits both carry one.
 */
export interface CountedLabel {
	/** A positive integer. */
	readonly count: number;
	/** One line, the singular noun phrase, such as `question`. */
	readonly one: string;
	/** One line, the plural noun phrase, such as `questions`. */
	readonly other: string;
}

/**
 * One reason a Session needs the user. `declarer` is the extension id that declared it, or
 * `@runtime` for the runtime's own reasons; the host sets it and a declarer cannot supply it.
 * Reasons are an open set: a reader that does not know one carries and shows it unchanged.
 */
export interface NeedsYouEntry {
	readonly declarer: string;
	readonly reason: string;
	readonly label: CountedLabel;
}

/**
 * A Session's needs-you sets, each with one entry per `(declarer, reason)` in set order: `own`
 * holds the Session's own entries, `tree` sums them with those of every Session it created,
 * directly or through other created Sessions, settled or not.
 */
export interface NeedsYouSets {
	/** Counts are approximate: some Sessions' contributions are missing or not yet current
	 * (building, repairing, or unreadable). A later snapshot may clear this marker. */
	readonly partial?: true;
	readonly own: readonly NeedsYouEntry[];
	readonly tree: readonly NeedsYouEntry[];
}

/** Bounds a declarer's label must meet; the host refuses a declaration that breaks them. */
export const COUNTED_LABEL_LIMITS = { formCharacters: 40 } as const;

/**
 * Why `label` is not a valid counted label, or undefined when it is one. Takes any value, so a
 * reader of stored or declared data checks shape and bounds in one call.
 */
export function countedLabelProblem(label: unknown): string | undefined {
	if (typeof label !== "object" || label === null)
		return "a label is a count with two noun phrases";
	const { count, one, other } = label as Record<string, unknown>;
	if (typeof count !== "number" || typeof one !== "string" || typeof other !== "string")
		return "a label is a count with two noun phrases";
	if (!Number.isSafeInteger(count) || count < 1) return "a label count must be a positive integer";
	for (const form of [one, other]) {
		if (form.trim() === "" || /[\r\n]/.test(form)) return "a label form must be one non-blank line";
		if ([...form].length > COUNTED_LABEL_LIMITS.formCharacters)
			return `a label form must be at most ${COUNTED_LABEL_LIMITS.formCharacters} characters`;
	}
	return undefined;
}

/** The forms of a noun a count is shown with, without the count. */
export type CountNoun = Pick<CountedLabel, "one" | "other">;

/**
 * What a client calls a live background call whose tool declares no noun. A tool's declared
 * noun replaces it, so the default is the one place the generic wording lives.
 */
export const DEFAULT_BACKGROUND_NOUN: CountNoun = {
	one: "background call",
	other: "background calls",
};

/** `held` with `label`'s count added: labels of one reason add, and the first one's forms stay. */
export function addCountedLabel(held: CountedLabel, label: CountedLabel): CountedLabel {
	return { ...held, count: held.count + label.count };
}

/** `<count> <one>` for a count of 1 and `<count> <other>` otherwise. */
export function showCountedLabel(label: CountedLabel): string {
	return `${label.count} ${label.count === 1 ? label.one : label.other}`;
}

/**
 * The shown labels as one phrase, in the order given: `A`, `A and B` or `A, B and C`. Empty when
 * there are none. Every client composes its sentences with this, so no client interprets a reason.
 */
export function joinCountedLabels(labels: readonly CountedLabel[]): string {
	const shown = labels.map(showCountedLabel);
	const last = shown.pop();
	if (last === undefined) return "";
	return shown.length === 0 ? last : `${shown.join(", ")} and ${last}`;
}

/**
 * The labels with those that share a noun, matched by their `one` form, added into the first of
 * them: one entry per noun, in the order the nouns first appear, with that first entry's forms.
 */
export function mergeCountedLabels(labels: readonly CountedLabel[]): CountedLabel[] {
	const merged = new Map<string, CountedLabel>();
	for (const label of labels) {
		const held = merged.get(label.one);
		merged.set(label.one, held === undefined ? label : addCountedLabel(held, label));
	}
	return [...merged.values()];
}
