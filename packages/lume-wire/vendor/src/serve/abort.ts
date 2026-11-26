// Ending a request's work when its signal aborts, without cancelling anything in the backend.
import type { CloseOptions } from "@repo/session-model";

/**
 * `pending`, or a rejection once `signal` aborts, so a request whose connection ended settles at
 * once and its view closes; what it awaited (a run's result, an admission, a lookup) goes on in
 * the backend. A handle `pending` gives after the abort, which no one will close, is closed.
 */
export function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		// Observed on every path, so an abandoned one that fails later is no unhandled rejection.
		pending
			.then((value) => {
				if (signal.aborted) closeLate(value);
				resolve(value);
			}, reject)
			.finally(() => signal.removeEventListener("abort", stop));
		const stop = () => reject(signal.reason);
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
	});
}

/** Closes `value` when it is a handle (a Session view, a fork), observing a close that fails. */
export function closeLate(value: unknown): void {
	if (typeof value === "object" && value !== null && "close" in value) {
		const { close } = value;
		if (typeof close === "function") Promise.resolve(close.call(value)).catch(() => undefined);
	}
}

/**
 * Closes `view` once `signal` aborts, so what reads through it (a stream waiting on its run, a
 * result) ends with it, and returns the close for the request's own end; it closes once.
 */
export function closedOnAbort(
	view: { close(options?: CloseOptions): Promise<void> },
	signal: AbortSignal,
): (options?: CloseOptions) => Promise<void> {
	let closing: Promise<void> | undefined;
	const close = (options?: CloseOptions) => {
		closing ??= view.close(options);
		return closing;
	};
	const onAbort = () => {
		close().catch(() => undefined);
	};
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	return (options?: CloseOptions) => {
		signal.removeEventListener("abort", onAbort);
		return close(options);
	};
}

/**
 * Reads `source` until it ends or `signal` aborts. Each read is raced against the abort, so a
 * cancel ends a stream on which nothing is arriving. The source is asked to return, not awaited:
 * one still inside a read finishes that read first. No run is cancelled.
 */
export async function* relayed<T>(
	source: AsyncIterable<T>,
	signal: AbortSignal,
): AsyncGenerator<T> {
	const reader = source[Symbol.asyncIterator]();
	const aborted = new Promise<"aborted">((wake) => {
		if (signal.aborted) wake("aborted");
		signal.addEventListener("abort", () => wake("aborted"), { once: true });
	});
	try {
		for (;;) {
			const next = await Promise.race([reader.next(), aborted]);
			if (next === "aborted" || next.done === true) return;
			yield next.value;
		}
	} finally {
		reader.return?.().catch(() => undefined);
	}
}
