import {
	DISCLOSURE_RENDERER,
	type DisclosureNode,
	type JsonValue,
	type Node,
	type Roles,
	type SemanticNode,
	type SplitNode,
} from "../model/types";
import { Builder } from "./base";
import { type NodeInput, node } from "./view";

/** A resizable container lets the user change its children's sizes; `.id()` keys the sizes kept. */
interface ContainerOptions extends Roles {
	resizable?: boolean;
}

/**
 * Children side by side. With `resizable`, the user changes their sizes; a size is cells, a
 * percentage or `fill`.
 */
export class Row extends Builder<Node & { kind: "row" }> {
	constructor(
		private readonly children: NodeInput[],
		private readonly roles: ContainerOptions = {},
	) {
		super();
	}

	protected build() {
		return { kind: "row" as const, children: this.children.map(node), ...this.roles };
	}
}

/** Children stacked top to bottom; sizes and `resizable` work as in a `Row`. */
export class Column extends Builder<Node & { kind: "column" }> {
	constructor(
		private readonly children: NodeInput[],
		private readonly roles: ContainerOptions = {},
	) {
		super();
	}

	protected build() {
		return { kind: "column" as const, children: this.children.map(node), ...this.roles };
	}
}

/**
 * Panes at least two, side by side (`direction` row, the default) or stacked, with sizes as
 * preferences. A client lets the user resize them and may show one at a time when they do not fit.
 */
export class Split extends Builder<SplitNode> {
	constructor(
		private readonly children: NodeInput[],
		private readonly options: { direction?: "row" | "column" } & Roles = {},
	) {
		super();
	}

	protected build(): SplitNode {
		return { kind: "split", children: this.children.map(node), ...this.options };
	}
}

/** A key with a node as its value, drawn as a labelled pair. */
export class KeyValue extends Builder<Node & { kind: "key_value" }> {
	constructor(
		private readonly key: string,
		private readonly value: NodeInput,
		private readonly roles: Roles = {},
	) {
		super();
	}

	protected build() {
		return { kind: "key_value" as const, key: this.key, value: node(this.value), ...this.roles };
	}
}

/** Data for a named client renderer; the `fallback` is what every other client draws. */
export class Semantic extends Builder<SemanticNode> {
	constructor(
		private readonly renderer: string,
		private readonly data: JsonValue,
		private readonly options: { fallback: NodeInput },
	) {
		super();
	}

	protected build(): SemanticNode {
		return {
			kind: "semantic",
			renderer: this.renderer,
			data: this.data,
			fallback: node(this.options.fallback),
		};
	}
}

/**
 * A collapsible block: `summary` is always shown, `fallback` is the expanded content. `id` names
 * the disclosure for a client's expansion state; `command` is a bare command name a client may
 * run from the expanded rows.
 */
export class Disclosure extends Builder<DisclosureNode> {
	constructor(
		private readonly disclosureId: string,
		private readonly summary: NodeInput,
		private readonly fallback: NodeInput,
		private readonly options: { command?: string } = {},
	) {
		super();
	}

	protected build(): DisclosureNode {
		const command = this.options.command;
		return {
			kind: "semantic",
			renderer: DISCLOSURE_RENDERER,
			data: {
				id: this.disclosureId,
				summary: node(this.summary),
				...(command === undefined ? {} : { command }),
			},
			fallback: node(this.fallback),
		};
	}
}
