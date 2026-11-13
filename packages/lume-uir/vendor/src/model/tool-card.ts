import { z } from "zod";
import type { ItemForms } from "./item-forms";
import { once } from "./once";
import type { View } from "./schema";
import type { Color, JsonValue, Node } from "./types";

/** The versioned semantic renderer of a call's row; see `ToolRowData`. */
export const TOOL_ROW_RENDERER = "uir.tool-row.v1" as const;

/** The versioned semantic renderer of the input a call was given; see `ToolInputData`. */
export const TOOL_INPUT_RENDERER = "uir.tool-input.v1" as const;

/** The versioned semantic renderer of a call's terminal output; see `OutputStreamData`. */
export const OUTPUT_STREAM_RENDERER = "uir.output-stream.v1" as const;

/** The versioned semantic renderer of a change to a file's text; see `DiffData`. */
export const DIFF_RENDERER = "uir.diff.v1" as const;

/** The versioned semantic renderer of a file's lines; see `SourceData`. */
export const SOURCE_RENDERER = "uir.source.v1" as const;

/** A client checks ranges against the output they index; the schema only fixes their shape. */
const stderrRanges = once(() => z.array(z.tuple([z.number().int(), z.number().int()])));

const outputStreamData = once(() =>
	z.object({
		/**
		 * Text the producer gives in place of the call's output: the live chunk a running call last
		 * streamed, or a diagnostic. Absent, the body is the call's own output.
		 */
		text: z.string().optional(),
		/**
		 * Which output came from stderr: `all` of the live text, or ascending `[start, end)` UTF-16
		 * ranges into the call's settled output.
		 */
		stderr: z.union([z.literal("all"), stderrRanges()]).optional(),
		/** Bytes of `text` the producer left out before it reached the call's update. */
		omittedBytes: z.number().int().nonnegative().optional(),
	}),
);

/** 1-based; 0 stands for an empty side, such as the old side of a hunk adding to an empty file. */
const lineNumber = once(() => z.number().int().nonnegative());

const diffData = once(() =>
	z.object({
		/** The changed file, which names its language. */
		path: z.string().optional(),
		/** A per-file heading when the producer composes several changes in one body. */
		label: z.string().optional(),
		/** The change as the file took it: windows of lines with their numbers in each side. */
		hunks: z
			.array(
				z.object({
					oldStart: lineNumber(),
					newStart: lineNumber(),
					lines: z.array(
						z.object({
							kind: z.enum(["context", "removed", "added"]),
							/** The line without its terminator. */
							text: z.string(),
							/** This side of the file's last line has no terminator. */
							noNewline: z.literal(true).optional(),
						}),
					),
				}),
			)
			.optional(),
		/** The producer stopped at its bound: changes after the last hunk are not in it. */
		cut: z.literal(true).optional(),
		/** Without hunks, the text the change removes, with no file positions. */
		removed: z.string().optional(),
		/** Without hunks, the text the change adds, with no file positions. */
		added: z.string().optional(),
	}),
);

const sourceData = once(() =>
	z.object({
		/** The file, which names its language. */
		path: z.string().optional(),
		/** The file line `text` starts at. */
		startLine: z.number().int().positive(),
		/** The lines; absent, they are the call's own output, which the card never copies. */
		text: z.string().optional(),
		/** The lines are not the whole file. */
		partial: z.literal(true).optional(),
	}),
);

const toolRowData = once(() =>
	z.object({
		/**
		 * The call's name on its row, such as `$` or `web search`; absent, the row is named from
		 * the call's activity facts.
		 */
		name: z.string().min(1).optional(),
		/** What the call does, after the name, on one line. */
		summary: z.string().optional(),
		/**
		 * Present when the call runs a command line: `source` is the command an opened row shows,
		 * `timeout` the kill limit in seconds the call set.
		 */
		command: z
			.object({
				source: z.string().optional(),
				timeout: z.number().positive().optional(),
			})
			.optional(),
		/** How the call's process ended: its exit `code`, or the kill limit in seconds it reached. */
		exit: z
			.object({
				code: z.number().int().optional(),
				timeout: z.number().positive().optional(),
			})
			.optional(),
		/** Secondary figures of the call, such as `42 lines` or `3 matches`, in the order read. */
		facts: z.array(z.string().min(1)).optional(),
		/** How many lines the call added and removed; `partial` when the count stops at a cut. */
		changes: z
			.object({
				added: z.number().int().nonnegative(),
				removed: z.number().int().nonnegative(),
				partial: z.literal(true).optional(),
			})
			.optional(),
		/**
		 * Why a failed call failed, when the tool knows more than its status: `reason` in words;
		 * `code` when the reason only words that identifier, which is then the output the model
		 * got; `mistake` when the call itself was wrong and the model can correct it.
		 */
		failure: z
			.object({
				reason: z.string().min(1),
				code: z.string().min(1).optional(),
				mistake: z.literal(true).optional(),
			})
			.optional(),
	}),
);

const toolInputData = once(() =>
	z.object({
		/** The input as the call was given it, which an opened row shows literally. */
		text: z.string(),
		/** The language `text` is written in, when it names one. */
		language: z.string().optional(),
	}),
);

/**
 * The data of `uir.tool-row.v1`: what a tool knows about one of its calls, as its row says it.
 * Its status, failure wording, clock, nesting, density and disclosure are not here: the client
 * draws those from the call's own facts.
 */
export type ToolRowData = z.output<ReturnType<typeof toolRowData>>;

/** The data of `uir.tool-input.v1`: the input a call was given, shown literally when opened. */
export type ToolInputData = z.output<ReturnType<typeof toolInputData>>;

/**
 * Everything a tool knows about one call, which `toolItemForms` turns into its forms: the row, the
 * input an opened row shows (without it, a call that failed shows its own input in full view; an
 * empty `text` shows none at all) and a body below it, a semantic node such as an output stream, or
 * Markdown (absent, a call the client has a kind for shows its own output, and any other shows
 * its input alone unless it failed).
 */
export interface ToolCardData extends ToolRowData {
	readonly input?: ToolInputData | undefined;
	readonly body?: Node | undefined;
}

/**
 * The data of `uir.diff.v1`: a change to one file's text, as `hunks` when the producer knows where
 * it landed, else as the `removed` and `added` text.
 */
export type DiffData = z.output<ReturnType<typeof diffData>>;

/** The data of `uir.source.v1`: consecutive lines of one file, numbered from `startLine`. */
export type SourceData = z.output<ReturnType<typeof sourceData>>;

/**
 * The data of `uir.output-stream.v1`: a call's terminal output. Inside a tool card it stands for
 * the call's own output, so the card never copies settled output: `text` is only the live chunk a
 * running call last streamed, or a diagnostic shown in its place.
 */
export type OutputStreamData = z.output<ReturnType<typeof outputStreamData>>;

/** JSON a declaration reads and must not change: the client shares it with every reader. */
export type FactJson =
	| null
	| boolean
	| number
	| string
	| readonly FactJson[]
	| { readonly [key: string]: FactJson };

/**
 * What a client knows of the work one entry of a call stands for, such as one agent it started.
 * A call that carries it is asked for the row of that one entry.
 */
export interface MemberFacts {
	/**
	 * The entry's position among the call's entries, which is also the index of its one activity
	 * fact: a declaration reads that entry's own part of the call's `input` (`input.run[index]`)
	 * to give the row a body of its own. Absent when the row stands for several entries, or the
	 * client cannot tell which entry it draws.
	 */
	readonly index?: number;
	/**
	 * What the row of this entry says about the work: how the call dispatched it (`queued` before
	 * it began, `running`, `sent` or `not sent` for a message to work already going), how it ended
	 * (`answered`, `failed`, `stopped`, `started` for a call that only admitted its work), or that
	 * its outcome is unknown (`lost`) or it was `killed` while the Session stood idle. Absent when
	 * the entry's report already says how it went.
	 */
	readonly state?: MemberState;
	/** How long the work ran, when the client knows. */
	readonly durationMs?: number;
	/**
	 * The entry's outcome is unknown (`lost`) but a later run of the same call succeeded in its
	 * place, so this attempt no longer needs a decision. Absent otherwise.
	 */
	readonly rerunSucceeded?: true;
}

/** The states a client reports for an entry of a call that started several things. */
export const MEMBER_STATES = [
	"queued",
	"running",
	"sent",
	"not sent",
	"answered",
	"started",
	"failed",
	"stopped",
	"killed",
	"lost",
] as const;
export type MemberState = (typeof MEMBER_STATES)[number];

/** One activity fact of a call, as a declaration reads it. */
export interface ActivityFactJson {
	readonly kind: string;
	readonly label?: string;
	/** The label in pieces, a coloured one naming what tells the entry apart (a role). */
	readonly labelSpans?: readonly { readonly text: string; readonly color?: Color }[];
	/** What a call that works with an existing entry does with it, such as `steer`. */
	readonly delegation?: string;
}

/**
 * What a card declaration reads about a call, as plain JSON: the canonical tool id and name, its
 * phase, its input (partial while it streams), its latest update while it runs, its activity
 * facts, and once it ended its status, details and output. Output cut at the model boundary is
 * absent, since it no longer has the shape the tool returned. A released call's end is its outcome.
 *
 * A client that draws a call that started several things as one row per entry asks for the forms
 * of each entry with `activity` holding that entry's fact alone and `member` holding what the
 * client knows of its work; a declaration then draws that entry.
 */
export interface ToolCallFacts {
	readonly toolId?: string;
	readonly toolName: string;
	readonly phase: "input" | "running" | "settled";
	readonly input?: FactJson;
	readonly update?: FactJson;
	readonly activity: readonly ActivityFactJson[];
	readonly outcome?: {
		readonly status: string;
		readonly output?: FactJson;
		readonly details?: FactJson;
	};
	readonly member?: MemberFacts;
}

/** The inputs of {@link toolCallFacts}: facts whose absent parts may be given as `undefined`. */
export type ToolCallFactsParts = Omit<ToolCallFacts, "outcome" | "member" | "update" | "input"> & {
	readonly input?: FactJson | undefined;
	readonly update?: FactJson | undefined;
	readonly outcome?:
		| {
				readonly status: string;
				readonly output?: FactJson | undefined;
				readonly details?: FactJson | undefined;
		  }
		| undefined;
	readonly member?: MemberFacts | undefined;
};

/**
 * The facts a card reads, with every absent part left out rather than `undefined`. Every client
 * and the host assemble a call's facts from their own records and finish here, so a part is
 * absent in one way everywhere.
 */
export function toolCallFacts(parts: ToolCallFactsParts): ToolCallFacts {
	const { input, update, outcome, member, ...rest } = parts;
	return {
		...rest,
		...(input === undefined ? {} : { input }),
		...(update === undefined ? {} : { update }),
		...(outcome === undefined
			? {}
			: {
					outcome: {
						status: outcome.status,
						...(outcome.output === undefined ? {} : { output: outcome.output }),
						...(outcome.details === undefined ? {} : { details: outcome.details }),
					},
				}),
		...(member === undefined ? {} : { member }),
	};
}

/**
 * A tool's card: a pure, synchronous function of the call's facts to the call's item forms. The
 * same facts give the same forms live, on replay and in any client; `undefined` leaves the call to
 * the client's generic card.
 */
export type ToolCardDeclaration = (call: ToolCallFacts) => ItemForms<View> | undefined;

function semanticData(node: unknown, renderer: string): unknown {
	if (typeof node !== "object" || node === null) return undefined;
	if (!("kind" in node) || node.kind !== "semantic") return undefined;
	if (!("renderer" in node) || node.renderer !== renderer) return undefined;
	return "data" in node ? node.data : undefined;
}

/** `data` as the semantic node's JSON, validated where a producer made it. */
export function toolRowJson(data: ToolRowData): JsonValue {
	// The round trip drops `undefined` fields, which JSON has no value for.
	return JSON.parse(JSON.stringify(toolRowData().parse(data)));
}

export function toolInputJson(data: ToolInputData): JsonValue {
	return JSON.parse(JSON.stringify(toolInputData().parse(data)));
}

export function outputStreamJson(data: OutputStreamData): JsonValue {
	return JSON.parse(JSON.stringify(outputStreamData().parse(data)));
}

/** The row a node carries when it is a whole, valid `uir.tool-row.v1` node. */
export function decodeToolRow(node: unknown): ToolRowData | undefined {
	const parsed = toolRowData().safeParse(semanticData(node, TOOL_ROW_RENDERER));
	return parsed.success ? parsed.data : undefined;
}

/** The input a node carries when it is a whole, valid `uir.tool-input.v1` node. */
export function decodeToolInput(node: unknown): ToolInputData | undefined {
	const parsed = toolInputData().safeParse(semanticData(node, TOOL_INPUT_RENDERER));
	return parsed.success ? parsed.data : undefined;
}

/** A semantic card body, or a nonempty column composed entirely of card bodies. */
function isCardBody(node: Node): boolean {
	if (node.kind === "column") return node.children.length > 0 && node.children.every(isCardBody);
	return (
		decodeDiff(node) !== undefined ||
		decodeSource(node) !== undefined ||
		decodeOutputStream(node) !== undefined ||
		node.kind === "markdown"
	);
}

/**
 * Whether a bounded body is the column `toolItemForms` writes for a card: its body alone, or the
 * call's own output stream when the card has none.
 */
function restatesBody(root: Node, body: Node | undefined): boolean {
	if (root.kind !== "column" || root.children.length !== 1) return false;
	const [only] = root.children;
	if (body === undefined) {
		const stream = decodeOutputStream(only);
		return stream !== undefined && Object.keys(stream).length === 0;
	}
	return JSON.stringify(only) === JSON.stringify(body);
}

/**
 * The card `forms` carry when they are a tool card's: a tool row for `row`, and an `open` form
 * that is a column holding the call's input and then at most one body of the kinds a card holds
 * (a change, file lines, an output stream, Markdown, or a column of these). Other forms a
 * client draws as the UIR they are. This is how a client reads what
 * `toolItemForms` wrote. Its `preview` and `live` restate the card's body, so forms whose bounded
 * bodies say anything else are the producer's own and not a tool card: reading the card would
 * draw the open body in their place.
 */
export function decodeToolCard(forms: ItemForms<View> | undefined): ToolCardData | undefined {
	const row = decodeToolRow(forms?.row.root);
	if (forms === undefined || row === undefined) return undefined;
	if (!("open" in forms)) return row;

	const { root } = forms.open;
	if (root.kind !== "column") return undefined;
	const [first, ...rest] = root.children;
	const input = decodeToolInput(first);
	const body = input === undefined ? first : rest[0];
	const extra = input === undefined ? rest : rest.slice(1);
	if (extra.length > 0) return undefined;
	if (body !== undefined && !isCardBody(body)) return undefined;
	for (const bounded of [forms.preview, forms.live])
		if (bounded !== undefined && !restatesBody(bounded.body.root, body)) return undefined;
	return {
		...row,
		...(input === undefined ? {} : { input }),
		...(body === undefined ? {} : { body }),
	};
}

export function diffJson(data: DiffData): JsonValue {
	return JSON.parse(JSON.stringify(diffData().parse(data)));
}

export function sourceJson(data: SourceData): JsonValue {
	return JSON.parse(JSON.stringify(sourceData().parse(data)));
}

/** The diff a node carries when it is a whole, valid `uir.diff.v1` node. */
export function decodeDiff(node: unknown): DiffData | undefined {
	const parsed = diffData().safeParse(semanticData(node, DIFF_RENDERER));
	return parsed.success ? parsed.data : undefined;
}

/** The source a node carries when it is a whole, valid `uir.source.v1` node. */
export function decodeSource(node: unknown): SourceData | undefined {
	const parsed = sourceData().safeParse(semanticData(node, SOURCE_RENDERER));
	return parsed.success ? parsed.data : undefined;
}

/** The output stream a node carries when it is a whole, valid `uir.output-stream.v1` node. */
export function decodeOutputStream(node: unknown): OutputStreamData | undefined {
	const parsed = outputStreamData().safeParse(semanticData(node, OUTPUT_STREAM_RENDERER));
	return parsed.success ? parsed.data : undefined;
}
