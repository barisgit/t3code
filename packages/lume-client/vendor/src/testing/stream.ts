/** An async envelope sequence that a fake pushes into and concludes with one terminal result. */
export interface FakeStream<TEnvelope, TResult> {
	/** Handed to the client as an observation stream; `completion` settles with the terminal result. */
	readonly iterable: AsyncIterable<TEnvelope> & { readonly completion: Promise<TResult> };
	/** Queues one envelope, or hands it to a waiting reader; ignored once the stream has ended. */
	push(envelope: TEnvelope): void;
	/** Ends the stream with a terminal result after the queued envelopes drain. */
	end(result: TResult): void;
	/** Rejects reads that find no queued envelope and no terminal result. */
	fail(error: unknown): void;
}

/**
 * Creates an observation stream owning its queue, its single pending reader, and its completion.
 * Queued envelopes are always read before a terminal result or failure, so a test can push
 * events and end the stream synchronously without the client losing either.
 */
export function createFakeStream<TEnvelope, TResult>(): FakeStream<TEnvelope, TResult> {
	const envelopes: TEnvelope[] = [];
	const completion = Promise.withResolvers<TResult>();
	let waiter:
		| ReturnType<typeof Promise.withResolvers<IteratorResult<TEnvelope, undefined>>>
		| undefined;
	let terminal: TResult | undefined;
	let failure: unknown;

	const next = (): Promise<IteratorResult<TEnvelope, undefined>> => {
		const envelope = envelopes.shift();
		if (envelope !== undefined) return Promise.resolve({ done: false, value: envelope });
		if (terminal !== undefined) return Promise.resolve({ done: true, value: undefined });
		if (failure !== undefined) return Promise.reject(failure);
		waiter = Promise.withResolvers();
		return waiter.promise;
	};

	return {
		iterable: {
			completion: completion.promise,
			[Symbol.asyncIterator]: () => ({ next }),
		},
		push(envelope) {
			if (terminal !== undefined) return;
			if (waiter === undefined) {
				envelopes.push(envelope);
				return;
			}
			const reader = waiter;
			waiter = undefined;
			reader.resolve({ done: false, value: envelope });
		},
		end(result) {
			terminal = result;
			completion.resolve(result);
			waiter?.resolve({ done: true, value: undefined });
			waiter = undefined;
		},
		fail(error) {
			failure = error;
			waiter?.reject(error);
			waiter = undefined;
		},
	};
}
