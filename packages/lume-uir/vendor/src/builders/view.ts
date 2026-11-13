import type { View } from "../model/schema";
import type { Action, Confirmation, Node } from "../model/types";
import { actionNames } from "../publication/actions";

/**
 * Anything that emits a node when a build reaches it. Build scope depends only on this contract, so
 * the concrete builders can depend on build scope without a cycle.
 */
export interface NodeBuilder {
	toNode(): Node;
}

/**
 * An extension callback that an action runs. UIR only collects it; the host that publishes the
 * view decides what it passes and what the result means.
 */
export type Callback = (...args: never[]) => unknown;

/** Prefix of the build-local token a callback action carries as `invoke.name` until the host lowers it. */
export const CALLBACK_TOKEN_PREFIX = "@cb";

/** An Action whose operation is a callback of the publisher, authored in place of `invoke`. */
export type CallbackAction = Confirmation & {
	id: string;
	label: string;
	key?: string;
	run: Callback;
};

/** An action as authored: a callback, or a named handler reference (`invoke`). */
export type ActionInput = CallbackAction | Action;

/** A node, or a builder that emits one when the build reaches it. */
export type NodeInput = Node | NodeBuilder;

/** Node content; a string is plain text. */
export type Content = NodeInput | string;

/** The node `value` is, or the node its builder emits into the active build. */
export const node = (value: NodeInput): Node => ("toNode" in value ? value.toNode() : value);
/** Like `node`, with a string becoming a plain text node. */
export const content = (value: Content): Node =>
	typeof value === "string" ? { kind: "text", text: value } : node(value);

/** What one `buildView` collects while its builders emit nodes. */
interface BuildContext {
	readonly callbacks: Map<string, Callback>;
}

/**
 * The build in progress. Builders emit their children through `toNode()`, which has no parameter
 * to carry the context, so nested builders find it here. Builds are synchronous, so one module
 * variable is enough; `buildView` restores the previous one for a build inside a build.
 */
let active: BuildContext | undefined;

/** A built view and its callbacks by build-local token; see {@link buildView}. */
export interface BuiltView {
	readonly view: View;
	readonly callbacks: ReadonlyMap<string, Callback>;
}

/**
 * Builds a view and collects its callbacks. Each callback action carries `invoke.name`, a token
 * that is unique within this build and starts with `CALLBACK_TOKEN_PREFIX`; `callbacks` maps each
 * token to its function. The token is not a published name: the host lowers every action of the
 * view with `lowerActions`, which derives the opaque, stable name from the action's holder and id.
 * Only the callbacks the built view references are returned.
 */
export function buildView(root: NodeBuilder | Node): BuiltView {
	const previous = active;
	const context: BuildContext = { callbacks: new Map() };

	active = context;
	try {
		const view: View = { uir: 1, root: node(root) };
		return { view, callbacks: referencedCallbacks(view, context.callbacks) };
	} finally {
		active = previous;
	}
}

/**
 * Builds what a publisher hands over as a surface or step view: a builder is built like
 * `buildView(builder)`, a view is taken as given and holds no callbacks.
 */
export function buildViewInput(input: View | NodeBuilder): BuiltView {
	return "toNode" in input ? buildView(input) : { view: input, callbacks: new Map() };
}

/**
 * A custom builder may build a node and then leave it out of the node it returns, so a build can
 * collect callbacks its view does not show. Those are dropped: a client may only reach a callback
 * the published view offers. Building does not validate, so the walk may meet a view the schema
 * would reject; such a view is never published, so its callbacks stay as collected and `toNode`
 * still sees them.
 */
function referencedCallbacks(
	view: View,
	callbacks: ReadonlyMap<string, Callback>,
): ReadonlyMap<string, Callback> {
	if (callbacks.size === 0) return callbacks;

	let names: Set<string>;
	try {
		names = actionNames(view.root);
	} catch {
		return callbacks;
	}
	return new Map([...callbacks].filter(([name]) => names.has(name)));
}

/** Whether a `buildView` is in progress; a builder outside one builds a view of its own. */
export function isBuilding(): boolean {
	return active !== undefined;
}

function building(): BuildContext {
	if (active === undefined) throw new Error("UIR builders emit nodes only inside a build");
	return active;
}

/**
 * The Action the view carries for an authored action. A callback action registers its function in
 * the active build under a fresh token; a handler reference passes through unchanged.
 */
export function bindAction(input: ActionInput): Action {
	if (!("run" in input)) return input;

	const context = building();
	const { run, ...rest } = input;
	const token = `${CALLBACK_TOKEN_PREFIX}${context.callbacks.size + 1}`;
	context.callbacks.set(token, run);
	return { ...rest, invoke: { name: token } };
}
