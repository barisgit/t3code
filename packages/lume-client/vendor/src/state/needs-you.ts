import type { NeedsYouSets } from "@repo/protocol";
import type { Applied, SessionEventOf, SessionViewState } from "./contracts";

/** Both sets empty: nothing needs the user, and what a producer that omits the sets means. */
export const NO_NEEDS: NeedsYouSets = Object.freeze({ own: [], tree: [] });

/** `needs_you`: the host's sets replace the held ones; an identical pair changes nothing. */
export function applyNeedsYou(
	state: SessionViewState,
	event: SessionEventOf<"needs_you">,
): Applied {
	const needsYou: NeedsYouSets = {
		own: event.own,
		tree: event.tree,
		...(event.partial === true ? { partial: true } : {}),
	};
	if (sameNeeds(state.needsYou, needsYou)) return { state, changed: [] };
	return { state: { ...state, needsYou }, changed: ["needsYou"] };
}

/**
 * Whether two set pairs hold the same entries in the same order. The sets are small and bounded
 * by the host, so comparing their serialized form is cheap and exact for these plain values.
 */
export function sameNeeds(a: NeedsYouSets, b: NeedsYouSets): boolean {
	return a === b || JSON.stringify(a) === JSON.stringify(b);
}
