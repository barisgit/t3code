import type { JsonValue } from "../primitives/json";
import type { ExactToolIdentity } from "./events";

/**
 * The forms the call's tool declares for it, which the host evaluated from the call's facts after
 * the event that changed them. `forms` replaces the call's earlier ones; `null` says the
 * declaration gives none now (it returned nothing, threw, or gave forms that are invalid or
 * oversized), so the client draws its generic card. The forms are UIR item forms
 * (`{ row, open?, preview?, live? }`, each a UIR view). A call whose tool declares no card gets no
 * such event. Forms are never stored in the Session: a client that reads the history finds them on
 * the `result` and `call_end` entries the host sends. The event is `{ type: "tool_forms" }` with
 * this payload.
 */
export interface ToolFormsPayload
	extends Pick<
		ExactToolIdentity,
		"responseId" | "toolStartedEntryId" | "parentOccurrence" | "toolCallId" | "toolId"
	> {
	readonly forms: JsonValue | null;
}
