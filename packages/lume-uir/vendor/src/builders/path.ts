import { PATH_RENDERER } from "../model/path";
import type { SemanticNode } from "../model/types";
import { Builder } from "./base";
import { Text } from "./primitives";
import { node } from "./view";

/**
 * A filesystem path as `uir.path.v1`: a client short of columns shortens it by its own path rule
 * (the terminal client abbreviates directories to their first letter, then drops leading ones)
 * instead of cutting its end. The fallback is the path as plain text.
 */
export class PathText extends Builder<SemanticNode> {
	constructor(private readonly path: string) {
		super();
	}

	protected build(): SemanticNode {
		return {
			kind: "semantic",
			renderer: PATH_RENDERER,
			data: { path: this.path },
			fallback: node(new Text(this.path)),
		};
	}
}
