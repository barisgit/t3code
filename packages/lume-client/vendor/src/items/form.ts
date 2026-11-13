/**
 * Surface-independent item forms: the steps an item is asked in, the answer each input shows,
 * and what submitting records. Answers come from three
 * places, nearest first: the user's local draft, the answer the host has stored, the input's
 * default. Only a draft or a default is ever sent; a stored answer already stands.
 */
import {
	type AssetInputPart,
	type ItemAnswer,
	type ItemField,
	type ItemInputAnswer,
	isImageMediaType,
	isKnownItemBlock,
	isKnownItemField,
	type ObservedItem,
	type ObservedItemAnswer,
	type ObservedItemInputAnswer,
	type ObservedItemInputBlock,
} from "@repo/protocol";

/** One input as the dialog asks it: its one-based position, its block, and the Markdown above it. */
export interface ItemStep {
	readonly input: number;
	readonly block: ObservedItemInputBlock;
	/** Markdown sources drawn above the input's header, in block order. */
	readonly markdown: readonly string[];
}

/** An input's answers the user gave in this client and has not seen stored yet, by input position. */
export type ItemDrafts = ReadonlyMap<number, ItemAnswer>;

/**
 * The inputs of `item` in order, each with the Markdown blocks between the previous input and
 * it. Markdown after the last input joins the last step, so every block is shown on some step;
 * an item without inputs keeps its Markdown in `markdown`. A block kind this client does not know
 * is shown as nothing (the protocol's evolution rule).
 */
export function itemSteps(item: Pick<ObservedItem, "blocks">): {
	readonly steps: readonly ItemStep[];
	readonly markdown: readonly string[];
} {
	const steps: ItemStep[] = [];
	let pending: string[] = [];
	for (const block of item.blocks) {
		if (!isKnownItemBlock(block)) continue;
		if (block.kind === "markdown") pending.push(block.text);
		else {
			steps.push({ input: steps.length + 1, block, markdown: pending });
			pending = [];
		}
	}
	const last = steps.at(-1);
	if (last === undefined) return { steps, markdown: pending };
	if (pending.length > 0)
		steps[steps.length - 1] = { ...last, markdown: [...last.markdown, ...pending] };
	return { steps, markdown: [] };
}

/** The input's field when this client knows its type; an unknown type shows as text only. */
export function knownField(block: ObservedItemInputBlock): ItemField | undefined {
	return isKnownItemField(block.field) ? block.field : undefined;
}

/** The input's field is one this client can answer. */
export function answerable(block: ObservedItemInputBlock): boolean {
	return knownField(block) !== undefined;
}

/** Tolerant wire reading: an unknown image shape must not silently turn into an imageless answer. */
export function knownImageParts(value: unknown): readonly AssetInputPart[] | undefined {
	return Array.isArray(value) &&
		value.every(
			(image: unknown): image is AssetInputPart =>
				typeof image === "object" &&
				image !== null &&
				"v" in image &&
				image.v === 1 &&
				"type" in image &&
				image.type === "asset" &&
				"ref" in image &&
				typeof image.ref === "string" &&
				image.ref.startsWith("asset://") &&
				"mediaType" in image &&
				typeof image.mediaType === "string" &&
				isImageMediaType(image.mediaType) &&
				(!("name" in image) || image.name === undefined || typeof image.name === "string") &&
				(!("byteLength" in image) ||
					image.byteLength === undefined ||
					(typeof image.byteLength === "number" &&
						Number.isSafeInteger(image.byteLength) &&
						image.byteLength >= 0)),
		)
		? value
		: undefined;
}

const isNumbers = (value: unknown): value is readonly number[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === "number");

/**
 * The answer as one this client knows: a newer version's answer shape, or a known one with the
 * wrong value types, is none (the wire cannot exclude either).
 */
export function knownAnswer(answer: ObservedItemAnswer | undefined): ItemAnswer | undefined {
	if (answer === undefined) return undefined;
	const images = "images" in answer ? knownImageParts(answer.images) : [];
	if (images === undefined) return undefined;
	const attached = images.length === 0 ? {} : { images };
	if (images.length > 0 && !("text" in answer || "other" in answer)) return undefined;
	if ("selected" in answer && isNumbers(answer.selected)) return { selected: answer.selected };
	if ("other" in answer && typeof answer.other === "string")
		return { other: answer.other, ...attached };
	if ("text" in answer && typeof answer.text === "string")
		return { text: answer.text, ...attached };
	if ("confirmed" in answer && typeof answer.confirmed === "boolean")
		return { confirmed: answer.confirmed };
	return undefined;
}

/** The selected option positions of a choice answer; none for any other shape. */
export function selectedOf(answer: ItemAnswer | undefined): readonly number[] {
	return answer !== undefined && "selected" in answer ? answer.selected : [];
}

/** A choice's `Other` text, including empty text; undefined for an absent or different answer. */
export function otherOf(answer: ItemAnswer | undefined): string | undefined {
	return answer !== undefined && "other" in answer ? answer.other : undefined;
}

/** Text, including an empty draft; undefined for an absent or different answer. */
export function textOf(answer: ItemAnswer | undefined): string | undefined {
	return answer !== undefined && "text" in answer ? answer.text : undefined;
}

/** Explicit yes or no; undefined means an absent or different answer, not a refusal. */
export function confirmedOf(answer: ItemAnswer | undefined): boolean | undefined {
	return answer !== undefined && "confirmed" in answer ? answer.confirmed : undefined;
}

/** The answer the host has stored for `input`, if this client knows its shape. */
export function storedAnswer(
	item: Pick<ObservedItem, "answers">,
	input: number,
): ItemAnswer | undefined {
	return knownAnswer(item.answers.find((answer) => answer.input === input)?.answer);
}

/**
 * The answer an input shows: the draft, else the stored answer, else its default. An emptied
 * selection hides only the default: the host refuses an empty selection and has no clearing, so a
 * stored answer still stands and shows until another selection replaces it.
 */
export function shownAnswer(
	item: Pick<ObservedItem, "answers">,
	drafts: ItemDrafts,
	step: ItemStep,
): ItemAnswer | undefined {
	const draft = drafts.get(step.input);
	const stored = storedAnswer(item, step.input);
	if (draft !== undefined && !(stored !== undefined && isEmptySelection(draft))) return draft;
	return stored ?? knownAnswer(step.block.default);
}

/** What one Send submits and which required inputs it would still leave without an answer. */
export interface ItemSendPlan {
	/** Drafts but emptied selections, then defaults of inputs with neither a draft nor a stored answer. */
	readonly answers: readonly ItemInputAnswer[];
	/** Positions of required inputs with no draft, stored answer or default, in order. */
	readonly missing: readonly number[];
}

/**
 * Plan a Send. A default counts as an answer only now, when the user sends the form, so it is
 * sent with the drafts; a stored answer stands already and is not sent again.
 */
export function sendPlan(
	item: Pick<ObservedItem, "answers">,
	drafts: ItemDrafts,
	steps: readonly ItemStep[],
): ItemSendPlan {
	const answers: ItemInputAnswer[] = [];
	const missing: number[] = [];
	for (const step of steps) {
		if (!answerable(step.block)) continue;
		const draft = drafts.get(step.input);
		const stored = storedAnswer(item, step.input);
		// A selection the user emptied is no answer to send, and the default no longer applies.
		const answer =
			draft !== undefined && isEmptySelection(draft)
				? undefined
				: (draft ?? (stored === undefined ? knownAnswer(step.block.default) : undefined));
		if (answer !== undefined) answers.push({ input: step.input, answer });
		if (answer === undefined && stored === undefined && step.block.optional !== true)
			missing.push(step.input);
	}
	return { answers, missing };
}

/** Removes drafts the host acknowledged, retaining any newer local edits for the next submission. */
export function retireItemDrafts(
	drafts: ItemDrafts,
	answers: readonly ObservedItemInputAnswer[],
): ItemDrafts {
	const remaining = new Map(drafts);
	for (const stored of answers) {
		if (JSON.stringify(remaining.get(stored.input)) === JSON.stringify(knownAnswer(stored.answer)))
			remaining.delete(stored.input);
	}
	return remaining;
}

const isEmptySelection = (answer: ItemAnswer): boolean =>
	"selected" in answer && answer.selected.length === 0;
