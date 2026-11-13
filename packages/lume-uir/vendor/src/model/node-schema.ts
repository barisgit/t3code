import { z } from "zod";
import { once } from "./once";
import {
	COLORS,
	type CollectionItem,
	DISCLOSURE_RENDERER,
	EMPHASES,
	HEADING_STYLES,
	type JsonValue,
	type Node,
	TONES,
} from "./types";

// The schema of every node kind, one union branch each, and the source of every node type in
// `types.ts`. A branch that embeds nodes is a function of the recursive node schema, which
// `schema.ts` owns together with decoding and tolerant healing; this module never imports that
// composition. Every schema is a memoized getter (`once`), so importing the module builds none.
// The recursive schemas are typed by the anchors `Node`, `CollectionItem` and `JsonValue`
// from `types.ts`, so a branch's output names them instead of inferring itself.

type NodeSchema = z.ZodType<Node>;

export const roles = once(() => ({
	tone: z.enum(TONES).optional(),
	emphasis: z.enum(EMPHASES).optional(),
	style: z.enum(HEADING_STYLES).optional(),
	/** Replaces the tone's foreground; emphasis and heading still apply. */
	color: z.enum(COLORS).optional(),
}));

export const jsonValue: () => z.ZodType<JsonValue> = once(() =>
	z.lazy(() =>
		z.union([
			z.string(),
			z.number(),
			z.boolean(),
			z.null(),
			z.array(jsonValue()),
			z.record(z.string(), jsonValue()),
		]),
	),
);

/** A name and JSON params the client sends back to the publisher, never a callback. */
export const actionRef = once(() =>
	z.object({
		name: z.string().min(1),
		params: z.record(z.string(), jsonValue()).optional(),
		stale: z.enum(["latest", "strict"]).optional(),
	}),
);

const actionBase = once(() => ({
	id: z.string().min(1),
	label: z.string().min(1),
	/**
	 * A lowercase key chord such as `s` or `ctrl+r`. The chord grammar is checked at publication
	 * (`publication/validate.ts`), not here: a chord a newer peer adds must not sink the node in an
	 * older client's tolerant parse.
	 */
	key: z.string().optional(),
	invoke: actionRef(),
}));

/**
 * One operation a holder offers. Destructive actions must carry `confirm`, which the type enforces
 * through the union; the text being nonempty is a publication rule, so its message names the action.
 */
export const action = once(() =>
	z
		.union([
			z.object({ ...actionBase(), destructive: z.literal(true), confirm: z.string() }),
			z.object({
				...actionBase(),
				destructive: z.literal(false).optional(),
				confirm: z.string().optional(),
			}),
		])
		.meta({ id: "UirAction" }),
);

const cells = once(() => z.number().int().min(1));

const PERCENTAGE = /^(?:[1-9]\d?|100)%$/;

// The pattern is what the JSON Schema publishes. The guard runs only once the pattern matched, so
// it adds no issue of its own; it carries the percentage into the output type.
export const size = once(() =>
	z.union([
		cells(),
		z
			.string()
			.regex(PERCENTAGE)
			.refine(isPercentage, { when: (payload) => payload.issues.length === 0 }),
		z.literal("fill"),
	]),
);

/** Highest `priority` a trailing value may carry. */
const PRIORITY_MAX = 1000;

/**
 * Fields every node accepts; `min` not above `max` is checked at publication. `id` is the generic
 * node identity; `priority` is read only on a collection item's trailing values; `actions` are
 * the node's own, with the node as their holder.
 */
export const layout = once(() => ({
	id: z.string().min(1).optional(),
	priority: z.number().int().min(0).max(PRIORITY_MAX).optional(),
	size: size().optional(),
	min: cells().optional(),
	max: cells().optional(),
	actions: z.array(action()).optional(),
}));

const layoutWithoutMax = once(() => {
	const { max: _max, ...rest } = layout();
	return rest;
});

export const itemCopy = once(() => z.object({ label: z.string().min(1), text: z.string() }));

// The branches that embed no nodes need no recursive schema, so they are built once here.

/** One run of a text node: its words and the roles that set it apart from the runs around it. */
export const textSpan = once(() => z.object({ text: z.string(), ...roles() }));

export const text = once(() =>
	z.object({
		kind: z.literal("text"),
		/** The whole text. With `spans` it is their words joined, which publication checks. */
		text: z.string(),
		/** Runs that each carry their own roles, for text whose parts mean different things. */
		spans: z.array(textSpan()).optional(),
		...roles(),
		...layout(),
	}),
);

export const divider = once(() => z.object({ kind: z.literal("divider"), ...layout() }));

export const badge = once(() =>
	z.object({ kind: z.literal("badge"), text: z.string(), ...roles(), ...layout() }),
);

export const spinner = once(() =>
	z.object({
		kind: z.literal("spinner"),
		label: z.string().optional(),
		...roles(),
		...layout(),
	}),
);

/** One share of a segmented bar; its `label` names it in the legend, its roles colour it. */
export const progressSegment = once(() =>
	z.object({ value: z.number().nonnegative(), label: z.string().optional(), ...roles() }),
);

export const progress = once(() =>
	z.object({
		kind: z.literal("progress"),
		// Its `max` is the progress scale, so it takes no size bound `max`.
		...layoutWithoutMax(),
		value: z.number(),
		max: z.number().optional(),
		label: z.string().optional(),
		/**
		 * Splits the bar into parts that each take their `value`'s share of `max` (their sum without
		 * one) in their own colour. A client that draws them ignores `value`, which a publisher sets
		 * to the sum for the clients that do not.
		 */
		segments: z.array(progressSegment()).optional(),
		...roles(),
	}),
);

export const tableColumn = once(() =>
	z.object({
		key: z.string(),
		heading: z.string(),
		/**
		 * Which edge the column's cells line up on. Without it a column whose every cell is a number
		 * lines up on the end and any other on the start, so digits align.
		 */
		align: z.enum(["start", "end"]).optional(),
	}),
);

export const table = once(() =>
	z.object({
		kind: z.literal("table"),
		columns: z.array(tableColumn()),
		rows: z.array(z.record(z.string(), jsonValue())),
		...roles(),
		...layout(),
	}),
);

export const logChunk = once(() => z.object({ id: z.string(), text: z.string() }));

export const log = once(() =>
	z.object({
		kind: z.literal("log"),
		chunks: z.array(logChunk()),
		...roles(),
		...layout(),
	}),
);

export const markdown = once(() =>
	z.object({
		kind: z.literal("markdown"),
		markdown: z.string(),
		...roles(),
		...layout(),
	}),
);

export const code = once(() =>
	z.object({
		kind: z.literal("code"),
		code: z.string(),
		language: z.string().optional(),
		...roles(),
		...layout(),
	}),
);

const formFieldBase = once(() =>
	z.object({
		id: z.string(),
		label: z.string(),
		input: z.enum(["text", "number", "boolean", "select"]),
		required: z.boolean().optional(),
		format: z.string().optional(),
		value: jsonValue().optional(),
		description: z.string().optional(),
		/** Colours the description, for example a warning the user should read before answering. */
		tone: z.enum(TONES).optional(),
		error: z.string().optional(),
		/** Presentation facts; the host remains the authoritative validator. */
		default: jsonValue().optional(),
		min: z.number().optional(),
		max: z.number().optional(),
		exclusiveMin: z.boolean().optional(),
		exclusiveMax: z.boolean().optional(),
		integer: z.boolean().optional(),
		reset: z.boolean().optional(),
		nullable: z.boolean().optional(),
		nullLabel: z.string().optional(),
	}),
);

/** A choice's identity (`value`, what is submitted) and what a client shows (`label`). */
const formOption = once(() => z.object({ value: z.string(), label: z.string() }));

export const formField = once(() =>
	formFieldBase().extend({ options: z.array(formOption()).optional() }),
);

export const form = once(() =>
	z.object({
		kind: z.literal("form"),
		...layout(),
		/** Stable identity of the form: its drafts are keyed by it. */
		id: z.string().min(1),
		fields: z.array(formField()),
		submit: action().optional(),
		/**
		 * What submitting does, as a short lowercase verb (`save`): a client names it on its submit
		 * affordance, for example `enter save`. A client without one uses its own generic word.
		 */
		verb: z.string().optional(),
		...roles(),
	}),
);

export const elapsed = once(() =>
	z.object({
		kind: z.literal("elapsed"),
		since: z.string(),
		until: z.string().optional(),
		...roles(),
		...layout(),
	}),
);

export const timestamp = once(() =>
	z.object({
		kind: z.literal("timestamp"),
		at: z.string(),
		relative: z.boolean().optional(),
		...roles(),
		...layout(),
	}),
);

// Strict, unlike the other nodes: publication returns the caller's object rather than the parse
// result, so a stripped `text` field would still reach clients as inline output. The owner and
// output id are required: storage identity is never inferred from the call id, which is local to
// the Session that ran the call.
export const output = once(() =>
	z.strictObject({
		kind: z.literal("output"),
		callId: z.string().min(1),
		ownerSessionId: z.string().min(1),
		outputId: z.string().min(1),
		live: z.boolean().optional(),
		...layout(),
	}),
);

export const transcript = once(() =>
	z.strictObject({
		kind: z.literal("transcript"),
		sessionId: z.string().min(1),
		...layout(),
	}),
);

// The branches that embed nodes, built from the recursive schemas they embed.

export const container = (node: NodeSchema) =>
	z.object({
		kind: z.enum(["row", "column"]),
		children: z.array(node),
		resizable: z.boolean().optional(),
		...roles(),
		...layout(),
	});

/** Panes that sit side by side or stacked; a client may show one at a time when they do not fit. */
export const split = (node: NodeSchema) =>
	z.object({
		kind: z.literal("split"),
		direction: z.enum(["row", "column"]).optional(),
		/** At least two, which publication checks. */
		children: z.array(node),
		...roles(),
		...layout(),
	});

export const keyValue = (node: NodeSchema) =>
	z.object({ kind: z.literal("key_value"), key: z.string(), value: node, ...roles(), ...layout() });

/** Longest item label, heading or verb. */
const LINE_MAX_LENGTH = 200;

/**
 * A nonempty single line of at most `LINE_MAX_LENGTH` characters: no CR, LF, or the Unicode line
 * and paragraph separators, which break a line like the header validator in `@repo/protocol` says.
 */
export const itemLine = once(() =>
	z
		.string()
		.min(1)
		.max(LINE_MAX_LENGTH)
		.regex(/^[^\r\n\u2028\u2029]*$/),
);

/**
 * The schema of one collection item, given the recursive `node` schema and the item schema its
 * `children` recurse into. It checks shape only; ids, `initial` and `selected` references are
 * cross-node rules in `publication/validate.ts`.
 */
export const collectionItem = (node: NodeSchema, item: z.ZodType<CollectionItem>) =>
	z.object({
		/** Unique within the collection, descendants included. */
		id: z.string(),
		/** The item's name for search and confirmation text; without one it is its content as text. */
		label: itemLine().optional(),
		/** A group line shown before the item; contiguous items with an equal heading share it. */
		heading: itemLine().optional(),
		/** Names Enter in a command step (`enter <verb>`); plain data, never invoked. */
		verb: itemLine().optional(),
		/**
		 * The id of the earlier item of the same level this one continues from: a client draws fork
		 * lines from it over the items it shows.
		 */
		continues: z.string().min(1).optional(),
		content: node,
		/** What a selected node shows while this item is selected. */
		detail: node.optional(),
		/** Columns by position; each value may carry `priority`. */
		trailing: z.array(node).optional(),
		/** Actions whose holder is this item. */
		actions: z.array(action()).optional(),
		copy: itemCopy().optional(),
		/**
		 * Whether a client first shows the item's children folded away, read when it first shows the
		 * collection like `initial`; what the user then folds or opens stays theirs.
		 */
		collapsed: z.boolean().optional(),
		/** Nested items, shown depth first after their parent. */
		children: z.array(item).optional(),
	});

/**
 * A list or a tree: one collection model, the tree being its hierarchical presentation. Its `id` is
 * required at publication when the collection is selectable, searchable, holds actions or is named
 * by a selected node.
 */
export const collection = (node: NodeSchema, item: z.ZodType<CollectionItem>) =>
	z.object({
		kind: z.enum(["list", "tree"]),
		items: z.array(collectionItem(node, item)),
		selectable: z.boolean().optional(),
		/** Whether a client offers a search field that filters items by label. */
		search: z.boolean().optional(),
		/**
		 * The publisher's search, for items it does not all publish: a client then filters nothing
		 * and sends each changed query, a string, as this action's input. The empty string clears it.
		 */
		query: action().optional(),
		/**
		 * For a collection too large to publish whole: the items held back `before` and `after` the
		 * published ones, in display order, ancestors kept for context not counted. A client asks for
		 * another stretch by sending `load` with `{ around: itemId }` or `{ edge: "start" | "end" }`,
		 * and the publisher republishes.
		 */
		more: z
			.object({
				before: z.number().int().nonnegative(),
				after: z.number().int().nonnegative(),
				load: action(),
			})
			.optional(),
		/** The id of the item (descendants included) a client selects when it first shows the collection. */
		initial: z.string().min(1).optional(),
		maxVisible: z.number().int().positive().optional(),
		empty: z.string().optional(),
		...roles(),
		...layout(),
	});

/** Shows the selected item's `detail` of the collection `of` names, or `none`. */
export const selected = (node: NodeSchema) =>
	z.object({
		kind: z.literal("selected"),
		of: z.string().min(1),
		none: node.optional(),
		...layout(),
	});

export const semantic = (node: NodeSchema) =>
	z.object({
		kind: z.literal("semantic"),
		// The disclosure renderer selects the `disclosure` branch. The refusal aborts this branch,
		// so a malformed disclosure is reported as a union failure, never as a wrong renderer.
		renderer: z.string().regex(/^(?!uir\.disclosure\.v1$)/, { abort: true }),
		data: jsonValue(),
		/** An ordinary node every client can draw; semantic nodes inside it fail publication. */
		fallback: node,
		...layout(),
	});

export const disclosure = (node: NodeSchema) =>
	z.object({
		kind: z.literal("semantic"),
		renderer: z.literal(DISCLOSURE_RENDERER),
		data: z.object({
			id: z.string().min(1),
			summary: node,
			command: z
				.string()
				.regex(/^[^/\s]\S*$/)
				.optional(),
		}),
		fallback: node,
		...layout(),
	});

/**
 * The node union's branches in their published order, which is also the order a parse tries them
 * in and the order of the JSON Schema's `anyOf`. `node` is the recursive node schema.
 */
export function nodeBranches(node: NodeSchema) {
	const item: z.ZodType<CollectionItem> = z.lazy(() => collectionItem(node, item));

	return [
		text(),
		container(node),
		split(node),
		divider(),
		keyValue(node),
		badge(),
		spinner(),
		progress(),
		collection(node, item),
		table(),
		log(),
		markdown(),
		code(),
		form(),
		elapsed(),
		timestamp(),
		selected(node),
		output(),
		transcript(),
		semantic(node),
		disclosure(node),
	] as const;
}

function isPercentage(value: string): value is `${number}%` {
	return PERCENTAGE.test(value);
}
