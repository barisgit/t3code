import type { SessionEvent } from "@repo/session-model";

// The fake's event cursors, as the kernel gives them (`packages/3a-kernel/kernel/src/events.ts`):
// the entry's seq in 16 digits, then the event's place among that entry's events.

/** A recorded event: one with a cursor. */
export type Recorded = Extract<SessionEvent, { readonly cursor: string }>;

/** Each recorded type's place among one entry's events. */
const PLACES = { entry: 0, inbox: 1, call: 2, wait: 3, child: 4, "wait-closed": 5 } as const;

/** The cursor of the event of `type` that the entry `seq` gives. */
export function cursorOf(seq: number, type: Recorded["type"]): string {
	return `${String(seq).padStart(16, "0")}.${String(PLACES[type]).padStart(2, "0")}`;
}

/** Checks a cursor as the kernel does: a malformed one, or one past the log, throws `TypeError`. */
export function checkCursor(cursor: string, lastSeq: number): void {
	const match = /^(\d{16})\.(\d{2})$/.exec(cursor);
	const seq = Number(match?.[1]);
	if (!match || seq < 1 || !Number.isSafeInteger(seq))
		throw new TypeError(`${JSON.stringify(cursor)} is not an event cursor.`);
	if (seq > lastSeq) throw new TypeError("The cursor is past the end of the log.");
}
