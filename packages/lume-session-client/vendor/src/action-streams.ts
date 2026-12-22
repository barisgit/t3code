import type { Json } from "@repo/data";
import {
	cancellableStream,
	LaggedError,
	type OperationOutcome,
	type OperationStream,
	UnreadQueue,
} from "@repo/session-model";
import { RemoteError } from "@repo/wire";
import {
	ConnectError,
	errorOf,
	type Outcome,
	type Outgoing,
	type Requests,
	UNREAD,
	unavailable,
} from "./request";

/**
 * An action's run: output frames, then its result, sent at once. Leaving the output or aborting
 * `signal` sends a `cancel`, which stops the output and not the result. The output ends quietly
 * when this client closes; a lost connection or a failed run throws after what was written. A
 * reader that falls behind, here or on the host (a `lagged` frame), gets what was held, then
 * `LaggedError`; past this bound the output is cancelled at once, and the result still arrives.
 */
export function output(
	requests: Requests,
	frame: Outgoing,
	signal?: AbortSignal,
): { readonly output: AsyncIterable<string>; readonly outcome: Promise<Outcome> } {
	const written = new UnreadQueue<string>(UNREAD);
	let lagged = false;
	let finished: { readonly outcome: Outcome; readonly quiet: boolean } | undefined;
	let left = false;
	let wake: () => void = () => undefined;
	let settle: (outcome: Outcome) => void = () => undefined;
	const outcome = new Promise<Outcome>((done) => {
		settle = done;
	});
	const finish = (result: Outcome, quiet = false) => {
		finished = { outcome: result, quiet };
		settle(result);
		wake();
	};
	const id = requests.open(frame, {
		frame: (response) => {
			if ("output" in response) {
				if (left || lagged) return;
				if (!written.push(response.output)) {
					lagged = true;
					// Only the output stops; the result still arrives on the same request.
					requests.cancel(response.id);
				}
				return wake();
			}
			if ("lagged" in response) {
				lagged = true;
				return wake();
			}
			requests.drop(response.id);
			const error = errorOf(response);
			finish(error ? { error } : { value: "value" in response ? response.value : null });
		},
		closed: (error) =>
			finish({ error: error ?? new ConnectError("unreachable", "The client is closed.") }, !error),
	});
	if (typeof id !== "number") finish({ error: id });
	// Once: the reader no longer wants output. The result still arrives on the same request.
	const leave = () => {
		if (left) return;
		left = true;
		written.clear();
		// After lag the output was already cancelled, here or by the host.
		if (typeof id === "number" && finished === undefined && !lagged) requests.cancel(id);
		wake();
	};
	if (signal?.aborted) leave();
	else signal?.addEventListener("abort", leave, { once: true });

	async function* read(): AsyncGenerator<string> {
		try {
			while (!left) {
				const next = written.shift();
				if (next !== undefined) {
					yield next;
					continue;
				}
				if (lagged) throw new LaggedError("The action's output exceeded its unread limit.");
				if (finished !== undefined) {
					if ("error" in finished.outcome && !finished.quiet) throw finished.outcome.error;
					return;
				}
				await new Promise<void>((done) => {
					wake = done;
				});
			}
		} finally {
			signal?.removeEventListener("abort", leave);
			leave();
		}
	}
	return { output: read(), outcome };
}

/**
 * An extension operation's answer, resolved on its first frame: a `value` is the outcome, and
 * `opened` gives `{ value }`, a stream of the `outcome` frames that follow until `end`. Before
 * the first frame an `error` frame or a lost connection rejects, as for any request; aborting
 * `signal` then sends a `cancel` and resolves `unavailable`. The stream never throws: an `error`
 * frame or a lost connection is its last item, `{ failed: unavailable }`, and this client's
 * close ends it quietly. Leaving it or aborting `signal` sends a `cancel` and ends it at once.
 * A reader that falls behind gets what was held, then `{ failed: lagged }`; the request is
 * cancelled once the bound is passed.
 */
export function operation(
	requests: Requests,
	frame: Outgoing,
	signal?: AbortSignal,
): Promise<OperationOutcome<Json | OperationStream<Json>>> {
	const queue = new UnreadQueue<OperationOutcome<Json>>(UNREAD);
	/** The stream's last item, given after the queue: why it failed. */
	let last: OperationOutcome<Json> | undefined;
	let opened = false;
	let ended = false;
	/** Wakes the read waiting for a frame; the stream runs one read at a time. */
	let wake: () => void = () => undefined;
	const { promise, resolve, reject } =
		Promise.withResolvers<OperationOutcome<Json | OperationStream<Json>>>();
	const finish = (final?: OperationOutcome<Json>) => {
		if (!ended) last = final;
		ended = true;
		wake();
	};
	const id = requests.open(frame, {
		frame: (response) => {
			if (opened) {
				if (!("outcome" in response)) {
					requests.drop(response.id);
					// Ended: the reader checks `signal` itself, so an unread stream holds no listener.
					signal?.removeEventListener("abort", stop);
					const error = errorOf(response);
					finish(error && unavailable(error.message));
				} else if (!queue.push(response.outcome)) {
					if (requests.drop(response.id)) requests.cancel(response.id);
					signal?.removeEventListener("abort", stop);
					finish({ failed: { reason: "lagged", message: "The operation's stream lagged." } });
				}
				return wake();
			}
			if ("opened" in response) {
				opened = true;
				return resolve({ value: read() });
			}
			requests.drop(response.id);
			signal?.removeEventListener("abort", stop);
			const error = errorOf(response);
			if (error) return reject(error);
			if ("value" in response)
				return resolve(response.value as OperationOutcome<Json | OperationStream<Json>>);
			reject(new RemoteError("invalid", "An outcome was expected."));
		},
		closed: (error) => {
			signal?.removeEventListener("abort", stop);
			if (!opened) return reject(error ?? new ConnectError("unreachable", "The client is closed."));
			finish(error && unavailable(error.message));
		},
	});
	const stop = () => {
		queue.clear();
		if (typeof id === "number" && requests.drop(id)) requests.cancel(id);
		if (!opened) resolve(unavailable("The call was cancelled before it answered."));
		finish();
	};
	if (typeof id !== "number") reject(id);
	else if (signal?.aborted) stop();
	else signal?.addEventListener("abort", stop, { once: true });

	// Leaving the stream, read or not and mid-read too, cancels it at once.
	let left = false;
	const leave = async () => {
		left = true;
		signal?.removeEventListener("abort", stop);
		stop();
	};
	const read = () =>
		cancellableStream<OperationOutcome<Json>>({
			next: async () => {
				while (!signal?.aborted && !left) {
					let next = queue.shift();
					if (next === undefined && ended) [next, last] = [last, undefined];
					if (next !== undefined) {
						if ("failed" in next) await leave();
						return { done: false, value: next };
					}
					if (ended) break;
					await new Promise<void>((done) => {
						wake = done;
					});
				}
				await leave();
				return { done: true, value: undefined };
			},
			cancel: leave,
		});
	return promise;
}
