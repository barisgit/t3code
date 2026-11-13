import type { OperationResult, SessionChoice } from "@repo/protocol";
import type { OperationHandlers } from "./operation-types";
import { failure } from "./outcome";

/**
 * The fake App's model listing and choices. A test sets what `session.models` answers in
 * `models`, reads each `session.choose` choice in `chosen`, and makes the host refuse them with
 * `refusal`; the fake applies nothing, as the host's selection rules are tested where they live.
 */
export class FakeChoices {
	models: OperationResult<"session.models"> = { current: null, choices: [] };
	/** Accepted choices, in arrival order. */
	readonly chosen: SessionChoice[] = [];
	/** When set, `session.choose` fails `invalid_request` with this reason. */
	refusal: string | undefined;

	handlers(): Pick<OperationHandlers, "session.models" | "session.choose"> {
		return {
			"session.models": () => ({ result: this.models }),
			"session.choose": ({ choice }) => {
				if (this.refusal !== undefined) return failure("invalid_request", this.refusal);
				this.chosen.push(choice);
				return { result: { chosen: true } };
			},
		};
	}
}
