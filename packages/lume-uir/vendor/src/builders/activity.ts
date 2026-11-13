import {
	ACTIVITY_RENDERER,
	type ActivityData,
	type ActivityState,
	activityJson,
} from "../model/activity";
import type { Roles, SemanticNode } from "../model/types";
import { Builder } from "./base";
import { Row } from "./containers";
import { Text } from "./primitives";
import { node } from "./view";

/** States whose name says what the row would otherwise leave unsaid, in their words' roles. */
const SAID_STATES: Partial<Record<ActivityState, Roles>> = {
	queued: { emphasis: "dim" },
	stopped: { emphasis: "dim" },
	failed: { tone: "danger" },
	lost: { tone: "warning" },
};

/**
 * One piece of work as a row: `uir.activity.v1` data, with a fallback built from the same fields
 * (`reviewer diff review failed`), so a publisher states the work once.
 */
export class Activity extends Builder<SemanticNode> {
	constructor(private readonly data: ActivityData) {
		super();
	}

	protected build(): SemanticNode {
		const { state, name, color, label, status, target } = this.data;
		// The state reads in words where nothing else says it: a failure without its own status.
		const said = status ?? (SAID_STATES[state] === undefined ? undefined : state);
		return {
			kind: "semantic",
			renderer: ACTIVITY_RENDERER,
			data: activityJson(this.data),
			fallback: node(
				new Row([
					new Text(name, color === undefined ? { emphasis: "strong" } : { color }),
					...(label === undefined || label === "" ? [] : [new Text(label)]),
					...(target === undefined ? [] : [new Text(target, { emphasis: "dim" })]),
					...(said === undefined
						? []
						: [new Text(said, SAID_STATES[state] ?? { emphasis: "dim" })]),
				]),
			),
		};
	}
}
