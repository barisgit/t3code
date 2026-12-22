import { ConnectError } from "./request";

// When the client tries again and how long it waits: one classification of failures for the link
// and its watches, the delay between attempts, and the clock that waits it out.

const FIRST_DELAY_MS = 500;
/** Retries go on at this spacing for as long as the failure stays transient. */
const MAX_DELAY_MS = 30_000;

/** Waits; an abort of `signal` ends the wait at once and leaves no timer behind. */
export interface Clock {
	sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
	sleep: (ms, signal) =>
		new Promise((resolve) => {
			if (signal.aborted) return resolve();
			const done = (): void => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done, { once: true });
		}),
};

/** The wait after failure number `failures` (1-based): 0.5 s, doubling up to 30 s. */
export function retryDelay(failures: number): number {
	return Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** (failures - 1));
}

/**
 * Whether trying again can succeed: only a connection that was lost or could not be reached. A
 * refusal (`version`, `unauthorized`, any `RemoteError`, a deleted Session) and a value nobody
 * classified are permanent, so a defect never loops silently.
 */
export function isTransient(error: unknown): boolean {
	return error instanceof ConnectError && error.reason === "unreachable";
}

export function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

/**
 * `work`'s value, or `undefined` once `signal` aborts first: a caller that closes never waits for
 * an answer that may not come. A value that arrives after the abort goes to `discard`, so what it
 * holds is released, and a late rejection is observed.
 */
export async function unlessAborted<T>(
	work: Promise<T>,
	signal: AbortSignal,
	discard: (value: T) => Promise<void> = async () => undefined,
): Promise<{ readonly value: T } | undefined> {
	if (signal.aborted) {
		work.then(discard).catch(() => undefined);
		return undefined;
	}
	const aborted = Promise.withResolvers<undefined>();
	const abort = () => aborted.resolve(undefined);
	signal.addEventListener("abort", abort, { once: true });
	try {
		const settled = await Promise.race([work.then((value) => ({ value })), aborted.promise]);
		if (settled === undefined) work.then(discard).catch(() => undefined);
		return settled;
	} finally {
		signal.removeEventListener("abort", abort);
	}
}
