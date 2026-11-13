import {
	type AttachmentSnapshot,
	type ItemChangeResult,
	type LeaveIntent,
	normalizeSessionEvent,
	type ObservedSessionEvent,
	type OperationInput,
	type OperationMap,
	type SessionEventEnvelope,
	type SessionObserveResult,
} from "@repo/protocol";
import { type Connection, RESET_AFTER_RESTART } from "../connection/connection";
import type { Applied, SessionViewState } from "../state/contracts";
import { applySessionEvent } from "../state/session";
import { applyAttachSnapshot, initialSessionView, restartFromSnapshot } from "../state/snapshot";
import { type AssetSendPort, sendComposed, sendWithAssets } from "./asset-send";
import { AttachmentItems } from "./attachment-items";
import { chooseForAttachment, leaveAttachment } from "./attachment-negotiated";
import type {
	ClientClock,
	ClientOptions,
	SessionAssetSendInput,
	SessionAssetSendResult,
	SessionListener,
	SessionSendAndWaitInput,
	SessionSendAndWaitOptions,
	SessionSendAndWaitResult,
} from "./contracts";
import { AttachmentHistory } from "./history";
import { emitHooks, notifyListeners } from "./hooks";
import { IdleSettlement } from "./idle-settlement";
import { type SessionItems, sessionItems } from "./items";
import {
	isLeaseGone,
	isTransientReattachFailure,
	reattachDelay,
	reattachFailureMessage,
	systemClock,
} from "./reattach";

type SessionStream = Awaited<ReturnType<Connection["observeSession"]>>;

/**
 * One lease owns ordered events, coalesced notifications and reset recovery: transient failures
 * retry with backoff; permanent failures detach. Its `AttachmentHistory` pages and prunes here.
 */
export class SessionAttachment {
	#sessionId: string;
	readonly #connection: Connection;
	readonly #options: ClientOptions;
	readonly #attachInput: Omit<OperationMap["session.attach"]["input"], "sessionId">;
	readonly #onAttachmentReplaced: (retired: string, fresh: string) => void;
	readonly #onAttachmentClosed: (retired: string) => Promise<void>;
	readonly #listeners = new Set<SessionListener>();
	#state: SessionViewState = initialSessionView();
	#attachmentId = "";
	#loop: Promise<void> | undefined;
	#detached = false;
	/** Ends a retry wait and the history's reads the moment the attachment detaches. */
	readonly #stopWaiting = new AbortController();
	readonly #clock: ClientClock;
	/** Whether recovery has already released the lease `#attachmentId` names. */
	#leaseRetired = false;
	/** Every detach joins the first one's teardown. */
	#detaching: Promise<void> | undefined;
	#started = false;
	readonly #idleSettlement = new IdleSettlement();
	readonly #eventListeners = new Set<(envelope: SessionEventEnvelope) => void>();
	readonly #assetPort: AssetSendPort;
	readonly #history: AttachmentHistory;
	/** The Session's item operations; they follow the Session when recovery moves the attachment. */
	readonly items: SessionItems;
	readonly #openItems: AttachmentItems;

	constructor(
		connection: Connection,
		options: ClientOptions,
		sessionId: string,
		attachInput: Omit<OperationMap["session.attach"]["input"], "sessionId">,
		onAttachmentReplaced: (retired: string, fresh: string) => void,
		onAttachmentClosed: (retired: string) => Promise<void>,
		onItemChanged?: (sessionId: string, itemId: string, result: ItemChangeResult) => void,
	) {
		this.#connection = connection;
		this.#options = options;
		this.#clock = options.clock ?? systemClock;
		this.#sessionId = sessionId;
		this.#attachInput = attachInput;
		this.#onAttachmentReplaced = onAttachmentReplaced;
		this.#onAttachmentClosed = onAttachmentClosed;
		this.#assetPort = {
			ingest: (source) =>
				this.#connection.request("asset.ingest", {
					scope: { v: 1, attachmentId: this.#attachmentId },
					source,
				}),
			send: (input) => this.send(input),
		};
		this.items = sessionItems(
			connection,
			() => this.#sessionId,
			() => ({ v: 1, attachmentId: this.#attachmentId }),
			onItemChanged ?? ((sessionId, itemId, result) => this.itemChanged(sessionId, itemId, result)),
		);
		this.#history = new AttachmentHistory({
			sessionId: () => this.#sessionId,
			attachmentId: () => this.#attachmentId,
			connection,
			signal: this.#stopWaiting.signal,
			state: () => this.#state,
			apply: (applied) => this.#apply(applied),
			options,
		});
		this.#openItems = new AttachmentItems({
			connection,
			sessionId: () => this.#sessionId,
			state: () => this.#state,
			apply: (applied) => this.#apply(applied),
			detached: () => this.#detached,
			preview: attachInput.preview !== undefined,
		});
	}

	/** The snapshot's active family Session, which may differ from the one requested at attach. */
	get sessionId(): string {
		return this.#sessionId;
	}

	/** Fold a response received through this client into this attachment's question surfaces. */
	itemChanged(sessionId: string, itemId: string, result: ItemChangeResult): void {
		this.#openItems.changed(sessionId, itemId, result);
	}

	get attachmentId(): string {
		return this.#attachmentId;
	}

	get state(): SessionViewState {
		return this.#state;
	}

	onChange(listener: SessionListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Started once by Client; failed observation or tail load tears down the lease before rejecting. */
	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		const snapshot = await this.#connection.request("session.attach", {
			sessionId: this.#sessionId,
			...this.#attachInput,
		});
		this.#attachmentId = snapshot.attachmentId;
		this.#sessionId = snapshot.session.sessionId;

		try {
			this.#apply(applyAttachSnapshot(this.#state, snapshot));

			// observe from the attach cursor before any input is sent
			const stream = await this.#connection.observeSession({
				attachmentId: snapshot.attachmentId,
				cursor: snapshot.cursor,
			});
			try {
				// The open stream deduplicates commits racing the tail page by (sessionId, entryId).
				await this.#history.loadTail();
				await this.#openItems.load();
			} catch (error) {
				stream.cancel();
				throw error;
			}

			this.#loop = this.#run(stream);
		} catch (error) {
			this.#detached = true;
			await this.#connection
				.request("session.detach", { attachmentId: snapshot.attachmentId })
				.catch(() => undefined);
			throw error;
		}
	}

	send(input: Omit<OperationMap["session.send"]["input"], "attachmentId">) {
		return this.#connection.request("session.send", { attachmentId: this.#attachmentId, ...input });
	}

	/**
	 * Ingests the assets, then sends. `beforeSend` runs once they are staged, immediately before
	 * `session.send`; when it throws, nothing is sent and the call rejects with its error.
	 */
	sendWithAssets(
		input: SessionAssetSendInput,
		beforeSend?: () => void,
	): Promise<SessionAssetSendResult> {
		return sendWithAssets(this.#assetPort, input, beforeSend);
	}

	/**
	 * Send `input`, ingesting its assets first when it has any, and resolve once the Session
	 * delivered it, which a queued message waits for behind the running turn. Failures come back
	 * as data like {@link sendWithAssets}; unlike it, assetless content is sent unchanged.
	 */
	sendMessage(
		input: SessionSendAndWaitInput,
		beforeSend: () => void = () => undefined,
	): Promise<SessionAssetSendResult> {
		return sendComposed(this.#assetPort, input, beforeSend);
	}

	/**
	 * Dispatch one message after registering exact event observation, then
	 * resolve when the accepted queue burst reaches idle. Only one composed
	 * settlement may be active: Session idle does not say whose input it
	 * ended. A caller that follows its own input uses {@link sendMessage} and `OwnWork`.
	 */
	async sendAndWaitForIdle(
		input: SessionSendAndWaitInput,
		options: SessionSendAndWaitOptions = {},
	): Promise<SessionSendAndWaitResult> {
		if (this.#detached) throw new Error("attachment is detached");
		return this.#idleSettlement.sendAndWait(this.#assetPort, input, options);
	}

	/** Calls `listener` with each later event, in order, after the state applied it; returns its stop. */
	observeEvents(listener: (envelope: SessionEventEnvelope) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	/** The host’s usable model choices and the Session’s current model. */
	models = () => this.#connection.request("session.models", { attachmentId: this.#attachmentId });

	/** Run as a preset and role, on a model or at a thinking level, as the slash commands do. */
	choose = (choice: OperationInput<"session.choose">["choice"]) =>
		chooseForAttachment(this.#connection, this.#attachmentId, choice);

	updateConfig(patch: OperationMap["session.updateConfig"]["input"]["patch"]) {
		return this.#connection.request("session.updateConfig", {
			attachmentId: this.#attachmentId,
			patch,
		});
	}

	/**
	 * Stop the running turn and discard the Session's queued input. With `turnId`, stop only that
	 * turn and leave queued input alone; `aborted` is false when it was not running.
	 */
	abort(options: { readonly turnId?: string } = {}) {
		return this.#connection.request("session.abort", {
			attachmentId: this.#attachmentId,
			...options,
		});
	}

	/** Stop the Session's work for good, so nothing is offered for recovery on a later open. */
	stop() {
		return this.#connection.request("session.stop", { attachmentId: this.#attachmentId });
	}

	/**
	 * Stop waiting for the host's delivery-time preparation of input, so the text is delivered as
	 * the user sent it and the turn goes on. `skipped` is false when nothing was being prepared.
	 */
	skipPreparation() {
		return this.#connection.request("session.skipPreparation", {
			attachmentId: this.#attachmentId,
		});
	}

	/**
	 * Take back selected queued input without interrupting the turn. Withdrawn user sends fail
	 * `not_delivered` so senders restore their text; extension payload never returns as user text.
	 * `inputIds` limits caller ids; `userOnly` leaves extension sends queued. Taken input stays delivered.
	 */
	withdrawQueued(options: Omit<OperationInput<"session.withdrawQueued">, "attachmentId"> = {}) {
		return this.#connection.request("session.withdrawQueued", {
			attachmentId: this.#attachmentId,
			...options,
		});
	}

	/** Kill one live background call; an ended or foreign call resolves `not_running`. */
	killCall(callId: string) {
		return this.#connection.request("session.killCall", {
			attachmentId: this.#attachmentId,
			callId,
		});
	}

	/** Read a call's stored output tail unchanged; the renderer owns polling and retention. */
	readOutput(input: Omit<OperationMap["session.readOutput"]["input"], "attachmentId">) {
		return this.#connection.request("session.readOutput", {
			attachmentId: this.#attachmentId,
			...input,
		});
	}

	/**
	 * Run a shell command the user typed, where the Session's tools run. With `context` the model
	 * receives the command and its output at the Session's next step; without it only the user
	 * sees the record. Resolves once the command ended and its record is committed.
	 */
	shell(command: string, context: boolean) {
		return this.#connection.request("session.shell", {
			attachmentId: this.#attachmentId,
			command,
			context,
		});
	}

	/** Stop the Session's running shell command; resolves once its record is committed. */
	stopShell() {
		return this.#connection.request("session.stopShell", { attachmentId: this.#attachmentId });
	}

	/** Typed already_resolved outcomes come back as data, never as an error. */
	respond(requestId: string, value: OperationMap["ui.respond"]["input"]["value"]) {
		return this.#connection.request("ui.respond", {
			attachmentId: this.#attachmentId,
			requestId,
			value,
		});
	}

	/**
	 * Report an overlay lifecycle transition (opened/closed/dismissed). Pass the shown surface's
	 * `instance`; the owner ignores reports without it or for an earlier publication of the key.
	 */
	overlay(input: Omit<OperationMap["ui.overlay"]["input"], "attachmentId">) {
		return this.#connection.request("ui.overlay", {
			attachmentId: this.#attachmentId,
			...input,
		});
	}

	/**
	 * Run a published action. Copy `ext`, `key`, `instance` and `revision` from the surface that
	 * holds it and `name` and `params` from the Action's `invoke`; put what the user entered in
	 * `input`, never in `params`. Keep `requestId` across retries so a lost response resends safely.
	 */
	action(input: Omit<OperationMap["ui.action"]["input"], "attachmentId">) {
		return this.#connection.request("ui.action", {
			attachmentId: this.#attachmentId,
			...input,
		});
	}

	/**
	 * Complete a composer token through extension providers (`ui.completions`). A newer call or
	 * {@link cancelCompletion} supersedes a running one, which resolves `{ type: "cancelled" }`.
	 */
	complete(input: Omit<OperationMap["completion.complete"]["input"], "attachmentId">) {
		return this.#connection.request("completion.complete", {
			attachmentId: this.#attachmentId,
			...input,
		});
	}

	/** Cancel this attachment's running completion; `cancelled` says whether one ran. */
	cancelCompletion() {
		return this.#connection.request("completion.cancel", { attachmentId: this.#attachmentId });
	}

	/**
	 * Explicit user-driven durable history pagination. The request names this attachment, so a
	 * preview's history is the one the host bounded for it.
	 */
	entries(input?: Omit<OperationMap["session.entries"]["input"], "sessionId" | "attachmentId">) {
		return this.#history.entries(input);
	}

	/**
	 * Load one older durable page into state. Returns false when the origin has been reached.
	 * State-owning: pages always reconcile into the transcript rather than bypassing it.
	 *
	 * Concurrent calls share one request. `olderHistory` reads `loading` while it is in flight; a
	 * failed page records `failed` with its message and rejects, and calling again retries it.
	 */
	loadOlder(): Promise<boolean> {
		return this.#history.loadOlder();
	}

	/**
	 * Drop the oldest retained entries once the transcript exceeds `RETAINED_ENTRY_LIMIT` entries or
	 * `RETAINED_BYTE_LIMIT` bytes (`historyPruneDue`), at the cut `historyCut` picks, and keep the
	 * older cursor exact, so `loadOlder` reloads precisely the dropped entries. Call it only while following the latest output: pruned history leaves the
	 * transcript, so pruning while a reader looks at it would pull it away.
	 *
	 * `stillWanted` runs once the read lands, immediately before the drop: the caller's reasons to
	 * prune (following the bottom, no held selection) may have ended while the read was in flight.
	 *
	 * Resolves true when it pruned. False when the transcript is within the bound, no safe cut
	 * exists, an older page or prune is in flight, the transcript changed during the read (a later
	 * call retries), `stillWanted` returned false, or the read failed; state is then unchanged.
	 */
	pruneHistory(options: { stillWanted?: () => boolean } = {}): Promise<boolean> {
		return this.#history.pruneHistory(options);
	}

	/** Leave one lease; failed stops stay retryable, and catalog errors wait for all closes. */
	detach(intent: LeaveIntent = "detach"): Promise<void> {
		this.#detaching ??= this.#detachAndJoin(intent).catch((error: unknown) => {
			if (!this.#detached) this.#detaching = undefined;
			throw error;
		});
		return this.#detaching;
	}

	async #detachAndJoin(intent: LeaveIntent): Promise<void> {
		// A failed start already released its lease.
		if (this.#detached) return;
		const leaving =
			this.#attachmentId === ""
				? Promise.resolve()
				: leaveAttachment(this.#connection, this.#attachmentId, intent);
		// A failed stop must remain visible and retryable, not become a successful detach.
		if (intent === "stop") await leaving;
		this.#detached = true;
		this.#stopWaiting.abort();
		this.#idleSettlement.reject("attachment detached before idle settlement");

		const catalogsClosed =
			this.#attachmentId === "" ? Promise.resolve() : this.#onAttachmentClosed(this.#attachmentId);
		const [failure] = await Promise.all([
			catalogsClosed.catch((error: unknown) => ({ error })),
			leaving.catch(() => undefined),
		]);
		await this.#loop;
		await this.#openItems.settled();
		if (failure) throw failure.error;
	}

	async #run(initial: SessionStream): Promise<void> {
		let stream = initial;
		try {
			for (;;) {
				for await (const raw of stream) {
					const received = raw as SessionEventEnvelope<{ readonly type: string }>;
					const event = normalizeSessionEvent(received.event);
					const envelope: SessionEventEnvelope = { ...received, event };
					const applied = applySessionEvent(this.#state, envelope);
					// Hooks and settlement observe the event only after it is applied.
					this.#apply(applied, event);
					if (event.type === "items_tree_changed") this.#openItems.refresh(event.revision);
					emitHooks(this.#options.hooks, this.sessionId, envelope);
					this.#idleSettlement.observe(envelope);
					notifyListeners(this.#eventListeners, envelope);
				}

				const result = (await stream.completion) as SessionObserveResult;
				if (result === RESET_AFTER_RESTART) this.#leaseRetired = true;
				if (result.type !== "reset_required" || this.#detached) {
					if (!this.#detached) {
						this.#idleSettlement.reject("session observation ended before idle settlement");
					}
					this.#apply({ state: { ...this.#state, status: "detached" }, changed: [] });
					return;
				}

				this.#apply({ state: { ...this.#state, status: "recovering" }, changed: [] });
				const resumed = await this.#reattach();
				if (resumed === undefined) {
					this.#apply({ state: { ...this.#state, status: "detached" }, changed: [] });
					return;
				}

				stream = resumed;
			}
		} catch {
			this.#idleSettlement.reject("session observation failed before idle settlement");
			this.#apply({ state: { ...this.#state, status: "detached" }, changed: [] });
		}
	}

	/**
	 * Recovery after `reset_required`: retry `#resume` while the failure is transient, waiting
	 * `reattachDelay` between attempts with the state `recovering` and `reattachFailure` set. A
	 * permanent failure, or a detach, ends it with undefined; the former is recorded as `detached`
	 * after the lease it may hold is released. Losing the connection ends a wait early, so the next
	 * attempt meets the closed connection and fails permanently instead of sleeping on.
	 */
	async #reattach(): Promise<SessionStream | undefined> {
		const connectionLost = new AbortController();
		const stopListening = this.#connection.onClose(() => connectionLost.abort());
		const stopSleeping = AbortSignal.any([this.#stopWaiting.signal, connectionLost.signal]);
		try {
			for (let failures = 1; ; failures += 1) {
				try {
					return await this.#resume();
				} catch (error) {
					if (this.#detached) return undefined;
					const reattachFailure = { attempts: failures, message: reattachFailureMessage(error) };
					if (!isTransientReattachFailure(error)) {
						this.#idleSettlement.reject("session recovery failed before idle settlement");
						// Best effort: nothing else will release a lease this attempt took.
						await this.#retireLease().catch(() => undefined);
						this.#apply({
							state: { ...this.#state, status: "detached", reattachFailure },
							changed: ["recovery"],
						});
						return undefined;
					}

					this.#apply({
						state: { ...this.#state, status: "recovering", reattachFailure },
						changed: ["recovery"],
					});
					await this.#clock.sleep(reattachDelay(failures), stopSleeping);
					if (this.#detached) return undefined;
				}
			}
		} finally {
			stopListening();
		}
	}

	/**
	 * One recovery attempt: retire the replaced lease, re-attach for a fresh snapshot and cursor,
	 * reload the durable tail (paging older until it overlaps retained history), then observe from
	 * the new cursor. Undefined when detach()/close() raced it. A failure after the attach leaves the
	 * fresh lease in `#attachmentId`, so the next attempt retires it like any replaced lease.
	 */
	async #resume(): Promise<SessionStream | undefined> {
		const retired = this.#attachmentId;
		await this.#retireLease();

		const fresh = await this.#connection.request("session.attach", {
			sessionId: this.#sessionId,
			...this.#attachInput,
		});

		if (this.#detached) {
			// detach()/close() raced recovery: retire the fresh lease and stop
			await this.#connection
				.request("session.detach", { attachmentId: fresh.attachmentId })
				.catch(() => undefined);
			return undefined;
		}

		this.#attachmentId = fresh.attachmentId;
		this.#leaseRetired = false;
		this.#onAttachmentReplaced(retired, fresh.attachmentId);
		if (fresh.session.sessionId === this.#sessionId) {
			this.#apply(applyAttachSnapshot(this.#state, fresh));
			await this.#history.loadUntilOverlap();
			await this.#openItems.load();
		} else {
			await this.#moveTo(fresh);
		}

		return this.#connection.observeSession({
			attachmentId: fresh.attachmentId,
			cursor: fresh.cursor,
		});
	}

	/**
	 * Recovery attached another Session of the family than the one this attachment held, because
	 * the family's active Session moved. Nothing of the old Session carries over: its entries
	 * cannot reconcile into the new one's transcript, so the view restarts from the snapshot and
	 * the new Session's tail, as a first attach does.
	 */
	async #moveTo(fresh: AttachmentSnapshot): Promise<void> {
		this.#sessionId = fresh.session.sessionId;
		this.#history.reset();
		// A settlement waits for the old Session's idle; the new one never reports it.
		this.#idleSettlement.reject("attachment moved to another Session before idle settlement");
		this.#apply(restartFromSnapshot(fresh));
		await this.#history.loadTail();
		await this.#openItems.load();
	}

	/**
	 * Release the current lease once. Retired only on a confirmed release or an answer proving it
	 * is gone; any other failure rejects and leaves the lease owned, so the next attempt retries the
	 * release before taking another lease.
	 */
	async #retireLease(): Promise<void> {
		if (this.#attachmentId === "" || this.#leaseRetired) return;
		try {
			await this.#connection.request("session.detach", { attachmentId: this.#attachmentId });
		} catch (error) {
			if (!isLeaseGone(error)) throw error;
		}
		this.#leaseRetired = true;
	}

	#apply(applied: Applied, event?: ObservedSessionEvent): void {
		const statusChanged = applied.state.status !== this.#state.status;
		if (applied.state === this.#state && applied.changed.length === 0 && !statusChanged) return;
		this.#state = applied.state;
		if (applied.changed.length === 0 && !statusChanged) return;
		for (const listener of [...this.#listeners]) listener(this.#state, applied.changed, event);
	}
}
