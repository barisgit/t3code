import { type AppProtocolPort, namedAttachmentIds, type ProtocolError } from "@repo/protocol";

/**
 * The server resources one served connection owns, and its open state.
 *
 * Ids enter only through adoption after the App creates them, and leave through release or
 * close. While open, a request naming an id this scope does not own is refused before it
 * reaches the port. Closing is memoized: it cancels open observations, reclaims every owned
 * resource on the App, and waits for creating requests still in flight, each of which releases
 * its own late result because adoption after close releases instead of recording.
 */
export class PortConnectionScope {
	readonly #port: AppProtocolPort;
	#open = true;
	readonly #attachmentIds = new Set<string>();
	readonly #appSubscriptionIds = new Set<string>();
	/** Retained after unsubscribe so a repeated command unsubscribe stays idempotent. */
	readonly #commandSubscriptionIds = new Set<string>();
	/** Command subscriptions that may still authorize observation or invocation. */
	readonly #activeCommandSubscriptionIds = new Set<string>();
	readonly #iterators = new Set<AsyncIterator<unknown>>();
	/** Settlements of in-flight requests that may create one of the resources above. */
	readonly #creators = new Set<Promise<void>>();
	#cleanup: Promise<void> | undefined;

	constructor(port: AppProtocolPort) {
		this.#port = port;
	}

	get open(): boolean {
		return this.#open;
	}

	/**
	 * Refuse a request that names a resource this connection does not own. `input` is the
	 * unchecked request object; the port still owns validating it.
	 */
	authorize(op: string, input: Readonly<Record<string, unknown>>): ProtocolError | undefined {
		// Every named attachment, not the first: the operation may act through the other.
		if (namedAttachmentIds(input).some((id) => !owns(this.#attachmentIds, id))) {
			return { code: "forbidden", message: "attachment is not owned by this connection" };
		}

		const subscriptionId = input.subscriptionId;
		if (op === "command.unsubscribe" && !owns(this.#commandSubscriptionIds, subscriptionId)) {
			return { code: "forbidden", message: "command subscription is not owned by this connection" };
		}

		const usesCommandSubscription =
			op === "command.observe" || (op === "command.invoke" && subscriptionId !== undefined);
		if (usesCommandSubscription && !owns(this.#activeCommandSubscriptionIds, subscriptionId)) {
			return { code: "forbidden", message: "command subscription is not active" };
		}

		// An app subscription another connection owns is unknown to this one, so it fails as the App
		// fails an unknown id. `not_found` rather than `forbidden` keeps the specified result for a
		// subscription this connection already unsubscribed, which leaves its scope.
		const usesAppSubscription = op === "app.observe" || op === "app.unsubscribe";
		if (usesAppSubscription && !owns(this.#appSubscriptionIds, subscriptionId)) {
			return { code: "not_found", message: "subscription not found" };
		}

		return undefined;
	}

	/** Close waits for `creator`, which must not reject, before its disposer resolves. */
	trackCreator(creator: Promise<void>): void {
		const settled: Promise<void> = creator.then(() => {
			this.#creators.delete(settled);
		});
		this.#creators.add(settled);
	}

	/** Close cancels `iterator` until the returned function forgets it. */
	retainIterator(iterator: AsyncIterator<unknown>): () => void {
		this.#iterators.add(iterator);
		return () => {
			this.#iterators.delete(iterator);
		};
	}

	// Adoption while open is synchronous, so the reply follows the App's answer in the same turn.
	// After close each adopt call instead returns the late release. Its rejection is absorbed; only a
	// port that throws synchronously throws out of the adopt call.

	/** Record a created attachment, or start detaching it when it resolved after close. */
	adoptAttachment(attachmentId: string, requestId: string): Promise<unknown> | undefined {
		if (this.#open) {
			this.#attachmentIds.add(attachmentId);
			return undefined;
		}
		return this.#port
			.request({ id: `late-att-${requestId}`, op: "session.detach", input: { attachmentId } })
			.catch(() => undefined);
	}

	/** Record a created command subscription, or start releasing it when it resolved after close. */
	adoptCommandSubscription(
		subscriptionId: string,
		requestId: string,
	): Promise<unknown> | undefined {
		if (this.#open) {
			this.#commandSubscriptionIds.add(subscriptionId);
			this.#activeCommandSubscriptionIds.add(subscriptionId);
			return undefined;
		}
		return this.#port
			.request({
				id: `late-command-${requestId}`,
				op: "command.unsubscribe",
				input: { subscriptionId },
			})
			.catch(() => undefined);
	}

	/** Record a created app subscription, or start releasing it when it resolved after close. */
	adoptAppSubscription(subscriptionId: string, requestId: string): Promise<unknown> | undefined {
		if (this.#open) {
			this.#appSubscriptionIds.add(subscriptionId);
			return undefined;
		}
		return this.#port
			.request({ id: `late-sub-${requestId}`, op: "app.unsubscribe", input: { subscriptionId } })
			.catch(() => undefined);
	}

	// Releases after close are left to close, which already owns reclaiming every resource.

	releaseAttachment(attachmentId: string): void {
		if (this.#open) this.#attachmentIds.delete(attachmentId);
	}

	/** The host ended every attachment of this connection at once, as `app.leave` does. */
	releaseAttachments(): void {
		if (this.#open) this.#attachmentIds.clear();
	}

	releaseAppSubscription(subscriptionId: string): void {
		if (this.#open) this.#appSubscriptionIds.delete(subscriptionId);
	}

	/** The id stays owned, so a repeated unsubscribe still reaches the App. */
	deactivateCommandSubscription(subscriptionId: string): void {
		if (this.#open) this.#activeCommandSubscriptionIds.delete(subscriptionId);
	}

	/**
	 * Idempotent; every call returns the same cleanup, which never rejects: a release that fails,
	 * by rejecting or by throwing synchronously, is absorbed and reclamation continues.
	 */
	close(): Promise<void> {
		this.#cleanup ??= this.#startCleanup();
		return this.#cleanup;
	}

	/**
	 * Starts the same cleanup for a caller that cannot wait, such as a transport close handler.
	 * The cleanup never rejects, so nothing goes unobserved; `close` returns it to whoever waits.
	 */
	beginClose(): void {
		this.#cleanup ??= this.#startCleanup();
	}

	#startCleanup(): Promise<void> {
		// Closed before the first release runs, so a creator answered during cleanup releases its
		// late resource instead of adopting it.
		this.#open = false;
		return this.#reclaim();
	}

	async #reclaim(): Promise<void> {
		for (const iterator of [...this.#iterators]) {
			this.#iterators.delete(iterator);
			await absorbFailure(() => iterator.return?.());
		}

		let n = 0;
		for (const attachmentId of [...this.#attachmentIds]) {
			this.#attachmentIds.delete(attachmentId);
			const id = `cleanup-att-${++n}`;
			await absorbFailure(() =>
				this.#port.request({ id, op: "session.detach", input: { attachmentId } }),
			);
		}

		for (const subscriptionId of [...this.#commandSubscriptionIds]) {
			this.#commandSubscriptionIds.delete(subscriptionId);
			this.#activeCommandSubscriptionIds.delete(subscriptionId);
			const id = `cleanup-command-${++n}`;
			await absorbFailure(() =>
				this.#port.request({ id, op: "command.unsubscribe", input: { subscriptionId } }),
			);
		}

		for (const subscriptionId of [...this.#appSubscriptionIds]) {
			this.#appSubscriptionIds.delete(subscriptionId);
			const id = `cleanup-sub-${++n}`;
			await absorbFailure(() =>
				this.#port.request({ id, op: "app.unsubscribe", input: { subscriptionId } }),
			);
		}

		// Without this, the disposer could resolve while an attach admitted before close is
		// still in flight, and a host disposing the App then would race its late release.
		await Promise.all(this.#creators);
	}
}

/**
 * Runs one cleanup release and absorbs its failure, thrown or rejected, so a single failing release
 * never leaves the resources after it unreclaimed. Nobody is left to report it to: the connection
 * is already gone.
 */
async function absorbFailure(release: () => Promise<unknown> | undefined): Promise<void> {
	try {
		await release();
	} catch {
		// Absorbed by contract; see above.
	}
}

function owns(ids: ReadonlySet<string>, id: unknown): boolean {
	return typeof id === "string" && ids.has(id);
}
