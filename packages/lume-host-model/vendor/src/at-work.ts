import type { SessionStatus } from "@repo/session-model";

const AT_WORK: ReadonlySet<SessionStatus> = new Set(["running", "queued", "waiting"]);

/**
 * Whether an agent's Session in `status` has work a stop ends: it runs, waits for a slot, or waits,
 * its own turn perhaps ended while an agent or job below it works on. Every client that offers
 * Stop on an agent asks this.
 */
export function atWork(status: SessionStatus): boolean {
	return AT_WORK.has(status);
}
