import type { z } from "zod";
import type * as schemas from "./node-schema";

// Node types come from their schemas in `node-schema.ts`, so a successful parse is the type and the
// two cannot drift. The recursion has named anchors instead of inferring itself: `JsonValue` and
// `Node` are written out here, and every type that embeds a node (or a `CollectionItem`) is an interface,
// which TypeScript resolves lazily. The recursive schemas are annotated with these names.

export const TONES = ["neutral", "info", "success", "warning", "danger", "accent"] as const;
export type Tone = (typeof TONES)[number];

export const EMPHASES = ["strong", "dim", "plain"] as const;
export type Emphasis = (typeof EMPHASES)[number];

export const HEADING_STYLES = ["heading"] as const;
export type HeadingStyle = (typeof HEADING_STYLES)[number];

/**
 * Named hues that tell items apart, such as one role from another. A colour carries no meaning of
 * its own (the tone does) and always decorates text that already names the thing. Clients map each
 * name to their own palette.
 */
export const COLORS = [
	"red",
	"orange",
	"yellow",
	"green",
	"cyan",
	"sky",
	"blue",
	"purple",
	"magenta",
] as const;
export type Color = (typeof COLORS)[number];

export const DISCLOSURE_RENDERER = "uir.disclosure.v1" as const;

/**
 * Renderer prefix of the placeholder a tolerant parse leaves in place of a node it cannot read;
 * `resolveViewForRender` turns it into an attributed `Unsupported UI` text.
 */
export const INVALID_RENDERER_PREFIX = "invalid:" as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
	[key: string]: JsonValue;
}

/** The fields of an object schema's shape, as a parse outputs them. */
type Fields<Shape extends z.core.$ZodShape> = z.output<z.ZodObject<Shape>>;

export type Roles = Fields<ReturnType<typeof schemas.roles>>;

/**
 * A size along the axis of the row or column that directly holds the node: a whole number of
 * cells, a percentage of the space left after dividers and gaps, or `fill`, an equal share of what
 * the other children leave. Without it a node takes its natural size, or fills inside a resizable
 * container.
 */
export type Size = z.output<ReturnType<typeof schemas.size>>;

/** A name and JSON params the client sends back to the publisher, never a callback. */
export type ActionRef = z.output<ReturnType<typeof schemas.actionRef>>;

/**
 * What an action asks of the user before it runs. A destructive action must say what it asks, so
 * the type refuses `destructive: true` without `confirm`; publication also refuses empty text.
 */
export type Confirmation =
	| { destructive: true; confirm: string }
	| { destructive?: false | undefined; confirm?: string | undefined };

/**
 * One operation a node, a collection item or a form offers. `id` is unique within its holder;
 * `key` is an optional lowercase chord hint (`s`, `enter`, `ctrl+r`) a client may bind; `invoke`
 * is what the client sends back. Never a callback.
 */
export type Action = z.output<ReturnType<typeof schemas.action>>;

/** Fields every node accepts. Sizes apply only inside a row, column or split. */
export type Layout = Fields<ReturnType<typeof schemas.layout>>;

export type TextNode = z.output<ReturnType<typeof schemas.text>>;

/** One run of a text node, with the roles that set it apart from the runs around it. */
export type TextSpan = z.output<ReturnType<typeof schemas.textSpan>>;

/**
 * A resizable container lets the user change its children's sizes and draws a divider between
 * them. Its `id` keys the sizes a client remembers; without one the client derives an identity
 * from the surface and the container's position.
 */
export interface ContainerNode extends z.output<ReturnType<typeof schemas.container>> {}

/**
 * Panes with sizes as preferences, in a row or a column (default row). A client lets the user
 * resize them and may show one at a time when they do not fit.
 */
export interface SplitNode extends z.output<ReturnType<typeof schemas.split>> {}

export type DividerNode = z.output<ReturnType<typeof schemas.divider>>;

export interface KeyValueNode extends z.output<ReturnType<typeof schemas.keyValue>> {}

export type BadgeNode = z.output<ReturnType<typeof schemas.badge>>;

export type SpinnerNode = z.output<ReturnType<typeof schemas.spinner>>;

/** `max` is the progress scale, so a progress node takes no size bound `max`. */
export type ProgressNode = z.output<ReturnType<typeof schemas.progress>>;

/** One share of a segmented progress bar. */
export type ProgressSegment = z.output<ReturnType<typeof schemas.progressSegment>>;

/**
 * One entry of a list or tree. `label` is its name for search and confirmation text, `heading` a
 * group line shown before it (shared by contiguous items with an equal heading), `verb` the word
 * that names Enter in a command step, `continues` the id of the earlier item of the same level it
 * continues from (a client draws fork lines from it, see `forkLines`), `detail` what a selected
 * node shows while it is selected, `trailing` short columns kept whole after the content,
 * `actions` operations whose holder is the item. `children` are nested items with the same shape;
 * display order is depth first and item ids are unique within the collection, descendants
 * included.
 */
export interface CollectionItem extends z.output<ReturnType<typeof schemas.collectionItem>> {}

/**
 * A list or a tree: selectable, searchable items with stable ids. `id` is required at publication
 * when the collection is selectable, searchable, holds actions or is named by a selected node.
 * Selection, focus, scrolling, search and copying are client-local, except that a collection with
 * a `query` action is searched by its publisher, and one with `more` publishes a stretch of its
 * items and loads another when a client asks. `initial` names the item a client selects when it
 * first shows the collection.
 */
export interface CollectionNode extends z.output<ReturnType<typeof schemas.collection>> {}

export type TableColumn = z.output<ReturnType<typeof schemas.tableColumn>>;

export type TableNode = z.output<ReturnType<typeof schemas.table>>;

export type LogChunk = z.output<ReturnType<typeof schemas.logChunk>>;

export type LogNode = z.output<ReturnType<typeof schemas.log>>;

export type MarkdownNode = z.output<ReturnType<typeof schemas.markdown>>;

export type CodeNode = z.output<ReturnType<typeof schemas.code>>;

export type FormField = z.output<ReturnType<typeof schemas.formField>>;

export type FormNode = z.output<ReturnType<typeof schemas.form>>;

/**
 * Time since `since`, ticking on the client clock. With `until` the span is over: clients show
 * the fixed duration from `since` to `until`, in the same format as a live one, and stop ticking.
 */
export type ElapsedNode = z.output<ReturnType<typeof schemas.elapsed>>;

/** A point in time. `relative` shows its age on the client clock (`5m ago`) instead of the time. */
export type TimestampNode = z.output<ReturnType<typeof schemas.timestamp>>;

/**
 * Data for a named client renderer, with a portable fallback. A renderer string cannot exclude
 * `uir.disclosure.v1` statically, so read a disclosure through `decodeDisclosure`.
 */
export interface SemanticNode extends z.output<ReturnType<typeof schemas.semantic>> {}

/**
 * The known semantic renderer `uir.disclosure.v1`: a collapsible block whose `data.summary` is
 * always shown and whose required `fallback` is the expanded content. `data.command` is a bare
 * command name (no slash or arguments) a client may run from the expanded rows.
 */
export interface DisclosureNode extends z.output<ReturnType<typeof schemas.disclosure>> {}

/**
 * The selected item's `detail` of the selectable collection `of` names, or `none` without one.
 * Selection never crosses the protocol.
 */
export interface SelectedNode extends z.output<ReturnType<typeof schemas.selected>> {}

/** A reference to a call's stored output; clients read the text, it never travels in the view. */
export type OutputNode = z.output<ReturnType<typeof schemas.output>>;

/**
 * A read-only, live view of a Session's transcript, drawn by the client with its own transcript
 * renderer. Only the Session id travels: the client reads the Session itself, and only when it is
 * the publishing Session or one of its descendants.
 */
export type TranscriptNode = z.output<ReturnType<typeof schemas.transcript>>;

export type Node =
	| TextNode
	| ContainerNode
	| DividerNode
	| KeyValueNode
	| BadgeNode
	| SpinnerNode
	| ProgressNode
	| SplitNode
	| CollectionNode
	| TableNode
	| LogNode
	| MarkdownNode
	| CodeNode
	| FormNode
	| ElapsedNode
	| TimestampNode
	| SemanticNode
	| DisclosureNode
	| SelectedNode
	| OutputNode
	| TranscriptNode;
