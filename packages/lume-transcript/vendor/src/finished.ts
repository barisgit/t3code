import { isFinal } from "@repo/fold";
import { callMachine } from "./machines";
import type { TurnPart } from "./view-types";

/**
 * Whether no later event changes `part`, so a server that serves finished parts sends each once:
 * - a text once its run has ended (`final`): until then a recorded batch can still extend it, as
 *   one of a stream other than the one its Step came from does after its Call is done;
 * - a tool Call `cancelled`, or in another final state of the Call machine with its model-facing
 *   `text` in, which the kernel records with the outcome but derives as a later `call` event. The
 *   kernel records the result's `media` (`call.media`) before that text in the same append, so
 *   the text is the last record that changes the part and a finished part has its media. A
 *   Call whose caller gives the model no text (a harness's own tool Call, a released Call resolved
 *   from outside) is never finished: its part is read from the view;
 * - a wait Call in a final state, and for an answerable wait only after its derived close too:
 *   a close can precede the Call's own outcome, and an unknown Call can still be resolved;
 * - a joined steer, a delivery, a switch and a compaction: each is one entry.
 * A record a finished tool part could not take marks its run degraded, never the part.
 */
export function isFinished(part: TurnPart): boolean {
	switch (part.kind) {
		case "text":
			return part.final;
		case "tool":
			if (part.degraded !== undefined) return false;
			return (
				part.status === "cancelled" ||
				(isFinal(callMachine, part.status) && part.text !== undefined)
			);
		case "wait":
			return (
				part.degraded === undefined &&
				isFinal(callMachine, part.status) &&
				part.phase?.state !== "open"
			);
		case "reasoning":
		case "input":
		case "delivery":
		case "switch":
		case "compaction":
		case "notice":
			return true;
	}
}
