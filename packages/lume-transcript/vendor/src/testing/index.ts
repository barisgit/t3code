// The transcript's shared fixture for any client: event sequences as data with the view each must
// give, and the readings of one sequence that different readers receive.
import type { SessionEvent } from "@repo/session-model";

export { type TranscriptCase, transcriptCases } from "./cases";
export { EventLog, recordedAt, type Settled } from "./events";

/** What a reader that subscribed after the events were written receives: the recorded ones. */
export function recordedOnly(events: readonly SessionEvent[]): SessionEvent[] {
	return events.filter((event) => "cursor" in event);
}

/**
 * What a reader receives that read the first `cut` events live, lost its connection, and resumed
 * with `events({ after })` at the last cursor it read: the recorded events after that cursor. The
 * live events in between are gone.
 */
export function resumedAt(events: readonly SessionEvent[], cut: number): SessionEvent[] {
	const read = events.slice(0, cut);
	const last = read.findLastIndex((event) => "cursor" in event);
	return [...read, ...recordedOnly(events.slice(last + 1))];
}
