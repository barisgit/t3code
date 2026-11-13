import type { BoundedBody, ItemForms } from "../model/item-forms";
import type { View } from "../model/schema";
import {
	decodeDiff,
	decodeSource,
	TOOL_INPUT_RENDERER,
	TOOL_ROW_RENDERER,
	type ToolCallFacts,
	type ToolCardData,
	type ToolInputData,
	type ToolRowData,
	toolInputJson,
	toolRowJson,
} from "../model/tool-card";
import type { Node, SemanticNode } from "../model/types";
import { outputStream } from "./tool-card";
import { buildView, type NodeInput } from "./view";

/** The view whose root is `root`, which is how a form is written. */
export function viewOf(root: NodeInput): View {
	return buildView(root).view;
}

/**
 * A call's row as a semantic node. Its fallback names the call and shows its command, so a client
 * without the renderer still says what the call did.
 */
export function toolRow(data: ToolRowData): SemanticNode {
	const heading: Node = {
		kind: "text",
		text: [data.name, data.summary].filter((part) => part !== undefined).join(" "),
	};
	const source = data.command?.source;
	return {
		kind: "semantic",
		renderer: TOOL_ROW_RENDERER,
		data: toolRowJson(data),
		fallback:
			source === undefined || source === data.summary
				? heading
				: { kind: "column", children: [heading, { kind: "code", code: source }] },
	};
}

/** The input a call was given as a semantic node; its fallback is the input as code. */
export function toolInput(data: ToolInputData): SemanticNode {
	return {
		kind: "semantic",
		renderer: TOOL_INPUT_RENDERER,
		data: toolInputJson(data),
		fallback: {
			kind: "code",
			code: data.text,
			...(data.language === undefined ? {} : { language: data.language }),
		},
	};
}

/** Statuses a call that did not succeed ends in, apart from a released call's. */
export const FAILED_TOOL_STATUSES: readonly string[] = [
	"error",
	"blocked",
	"unhandled",
	"aborted",
	"invalid",
];

/** The activity kinds of gathering calls, which never rest at a body. */
const GATHERING_KINDS: readonly string[] = ["read", "list", "search", "fetch"];

/** The activity kinds of calls that change files. */
const CHANGING_KINDS: readonly string[] = ["write", "edit", "delete", "move"];

/** The input and body of `card`, as the children of an open form. */
function openChildren(card: ToolCardData): Node[] {
	return [
		...(card.input === undefined ? [] : [toolInput(card.input)]),
		...(card.body === undefined ? [] : [card.body]),
	];
}

/** Whether the card's body holds a change or lines of its own. */
function hasChange(body: Node | undefined): boolean {
	if (body?.kind === "column") return body.children.some(hasChange);
	const change = decodeDiff(body);
	if (change !== undefined) {
		if (change.hunks !== undefined) return change.hunks.length > 0;
		return (change.removed ?? "") !== "" || (change.added ?? "") !== "";
	}
	const lines = decodeSource(body);
	return lines?.text !== undefined && lines.text !== "";
}

/**
 * The forms of a call whose card is `card`: the row, an open body with the input and the body,
 * and, as the builtin tools show them, a `preview` of the failure or of the change and a `live`
 * body of a command that runs. A call that did not succeed, ran past its limit or exited nonzero
 * previews its failure unless it was a mistake (its reason on the row is all there is); a call that
 * changes a file previews its change. A gathering call never previews.
 *
 * Each bounded body keeps the end the builtin cards draw: the last lines of a failed command and of
 * a change whose input still streams, so that growth stays visible, and the first lines of any
 * other failure or change and of a running command, so that its rows stay still as output grows.
 */
export function toolItemForms(card: ToolCardData, call: ToolCallFacts): ItemForms<View> {
	const status = call.outcome?.status;
	const failedStatus = status !== undefined && FAILED_TOOL_STATUSES.includes(status);
	const failed =
		failedStatus ||
		(card.exit?.code !== undefined && card.exit.code !== 0) ||
		card.exit?.timeout !== undefined ||
		card.failure !== undefined;
	const mistake = status === "invalid" || status === "unhandled" || card.failure?.mistake === true;
	const kind = call.activity[0]?.kind ?? "";

	const row = viewOf(toolRow(card));
	const open = viewOf({ kind: "column", children: openChildren(card) });
	const previewBody: Node[] = [card.body ?? outputStream({})];
	let preview: BoundedBody<View> | undefined;
	if (!mistake && !GATHERING_KINDS.includes(kind)) {
		if (failed)
			preview = {
				body: viewOf({ kind: "column", children: previewBody }),
				keep: kind === "execute" ? "end" : "start",
			};
		else if (CHANGING_KINDS.includes(kind) && hasChange(card.body))
			preview = {
				body: viewOf({ kind: "column", children: previewBody }),
				keep: call.phase === "input" ? "end" : "start",
			};
	}
	const live: BoundedBody<View> | undefined =
		call.phase === "running" && kind === "execute"
			? { body: viewOf({ kind: "column", children: previewBody }), keep: "start" }
			: undefined;

	return {
		row,
		open,
		...(preview === undefined ? {} : { preview }),
		...(live === undefined ? {} : { live }),
	};
}
