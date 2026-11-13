import type { View } from "../model/schema";
import type { Layout, Node } from "../model/types";
import { type ActionInput, bindAction, buildView, isBuilding, type NodeBuilder } from "./view";

/** The layout fields a builder sets; actions are kept as authored until the node is built. */
type BuilderLayout = Omit<Layout, "actions">;

/**
 * What every builder shares: the layout fields and actions it adds to the node its subclass
 * builds, and building a view of its own when used outside `buildView`.
 */
export abstract class Builder<T extends Node> implements NodeBuilder {
	private readonly layout: BuilderLayout = {};
	private authored: readonly ActionInput[] = [];

	protected abstract build(): T;

	/** Size along the axis of the row, column or split that directly holds this node. */
	size(size: NonNullable<Layout["size"]>): this {
		this.layout.size = size;
		return this;
	}

	min(cells: number): this {
		this.layout.min = cells;
		return this;
	}

	max(cells: number): this {
		this.layout.max = cells;
		return this;
	}

	/**
	 * The node's identity: required when it holds actions (the root excepted), and it keys the sizes
	 * a client remembers for a resizable container. Collections and forms take their id as an option.
	 */
	id(id: string): this {
		this.layout.id = id;
		return this;
	}

	/** How much a trailing value limits what its item stands for, 0 to 1000; clients drop low ones first. */
	priority(priority: number): this {
		this.layout.priority = priority;
		return this;
	}

	/** Actions whose holder is this node; they replace earlier ones. */
	actions(actions: readonly ActionInput[]): this {
		this.authored = actions;
		return this;
	}

	/**
	 * Outside `buildView` this builds a view of its own and throws when it holds callbacks: only a
	 * host that publishes the view can name them, so such views travel through a surface handle.
	 */
	toNode(): T {
		if (!isBuilding()) {
			const { view, callbacks } = buildView(this);
			if (callbacks.size > 0)
				throw new Error("This view holds callbacks; publish the builder through a surface handle");
			return view.root as T;
		}

		const built = this.build();
		const actions = this.authored.map(bindAction);
		return { ...built, ...this.layout, ...(actions.length === 0 ? {} : { actions }) };
	}

	toView(): View {
		return { uir: 1, root: this.toNode() };
	}
}
