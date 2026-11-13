import {
	type AppEventEnvelope,
	type AppObserveResult,
	normalizeAppEvent,
	type OperationMap,
	type SessionDescriptor,
} from "@repo/protocol";
import type { Connection } from "../connection/connection";
import type { AppUpdates } from "../lifecycle/app-updates";
import type { CatalogListener } from "../lifecycle/contracts";
import {
	applyCatalogEvent,
	applyCatalogSnapshot,
	type CatalogState,
	catalogClosed,
	catalogRecovering,
	catalogUnresolvedParents,
	initialCatalog,
} from "./sessions";

type CatalogView = CatalogState["view"];
type CatalogSnapshot = OperationMap["app.subscribe"]["result"];
type CatalogPage = OperationMap["app.catalogPage"]["result"];
type ChildPage = CatalogState["childPages"] extends ReadonlyMap<string, infer Page> ? Page : never;
type AppStream = Awaited<ReturnType<Connection["observeApp"]>>;

/** The epochs a page request was admitted under; a result is published only while both hold. */
interface PageAdmission {
	readonly generation: number;
	readonly pageEpoch: number;
}

/**
 * The live session catalog of one client: its state and listeners, the app
 * subscription and observation loop, and every epoch that decides whether a
 * late result may still be published.
 *
 * Three counters arbitrate stale results. `request` orders view transitions, so
 * only the newest `setView` adopts its subscription. `generation` names the
 * adopted subscription; an observation loop or page from an older one never
 * publishes. `pageEpoch` advances on every snapshot replacement (adoption and
 * reset recovery), so pages fetched against a replaced snapshot are dropped.
 *
 * The owning client keeps the closed flag and the close order. Retiring the
 * subscription and joining the loop stay separate operations so the client can
 * close the connection between them: the loop ends only once the connection does.
 */
export class SessionCatalog {
	readonly #connection: Connection;
	readonly #appUpdates: AppUpdates;
	/** Read per request: the caller may change its options object after connecting. */
	readonly #pageLimit: () => number | undefined;
	readonly #isClosed: () => boolean;
	readonly #listeners = new Set<CatalogListener>();
	readonly #transitions = new Set<Promise<void>>();
	#state: CatalogState;
	#loop: Promise<void> | undefined;
	#subscriptionId: string | undefined;
	#generation = 0;
	#request = 0;
	#pageEpoch = 0;

	constructor(
		connection: Connection,
		view: CatalogView,
		pageLimit: () => number | undefined,
		isClosed: () => boolean,
		appUpdates: AppUpdates,
	) {
		this.#connection = connection;
		this.#appUpdates = appUpdates;
		this.#pageLimit = pageLimit;
		this.#isClosed = isClosed;
		this.#state = initialCatalog(view);
	}

	get state(): CatalogState {
		return this.#state;
	}

	onChange(listener: CatalogListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Subscribe in the current view and start observing; rejects when either step fails. */
	start(deferHistory = false): Promise<void> {
		return this.#start(this.#state.view, ++this.#request, deferHistory);
	}

	/** Switch views through a fresh subscription; a newer call supersedes this one. */
	async setView(view: CatalogView): Promise<void> {
		const request = ++this.#request;
		if (view === this.#state.view) return;

		const transition = this.#start(view, request);
		this.#transitions.add(transition);
		try {
			await transition;
		} finally {
			this.#transitions.delete(transition);
		}
	}

	/** Load the next root page, or the next child page of `parentSessionId`. */
	async loadPage(parentSessionId?: string): Promise<void> {
		const admission: PageAdmission = { generation: this.#generation, pageEpoch: this.#pageEpoch };
		const admittedSessions = this.#state.sessions;
		const cursor =
			parentSessionId === undefined
				? this.#state.nextCursor
				: this.#state.childPages.get(parentSessionId)?.nextCursor;

		if (parentSessionId !== undefined) this.#setChildPage(parentSessionId, "loading", cursor);

		let page: CatalogPage;
		try {
			page = await this.#requestPage(parentSessionId, cursor);
		} catch (error) {
			if (this.#admits(admission) && parentSessionId !== undefined)
				this.#setChildPage(parentSessionId, "error", cursor);
			throw error;
		}

		if (!this.#admits(admission)) return;
		this.#publishPage(parentSessionId, page, admittedSessions);
	}

	/**
	 * Settles once the view transitions in flight have; their failures belong to their callers.
	 * Returns the settlement itself rather than awaiting it, so a caller's single await of it takes
	 * no more turns than awaiting the transitions directly.
	 */
	settleTransitions(): Promise<unknown> {
		return Promise.allSettled([...this.#transitions]);
	}

	/**
	 * Release the adopted app subscription, ignoring unsubscribe failures. Undefined when there
	 * is none, so the caller continues without yielding.
	 */
	retireSubscription(): Promise<unknown> | undefined {
		if (this.#subscriptionId === undefined) return undefined;
		return this.#unsubscribe(this.#subscriptionId);
	}

	/**
	 * Forget the retired subscription and mark the state closed without notifying listeners. The
	 * observation loop publishes the closed state once the connection ends its stream.
	 */
	markClosed(): void {
		this.#subscriptionId = undefined;
		this.#state = catalogClosed(this.#state);
	}

	/** The observation loop, once started; it never rejects. */
	get loop(): Promise<void> | undefined {
		return this.#loop;
	}

	async #start(view: CatalogView, request: number, deferHistory = false): Promise<void> {
		const snapshot = await this.#subscribe(view, deferHistory);
		if (this.#supersedes(request)) {
			await this.#unsubscribe(snapshot.subscriptionId);
			return;
		}

		// Adopt in the continuation of the stream's reply: a page queued right behind it must find
		// its generation already retired.
		let stream: AppStream;
		try {
			stream = await this.#openStream(snapshot);
		} catch (error) {
			await this.#unsubscribe(snapshot.subscriptionId);
			throw error;
		}

		if (this.#supersedes(request)) {
			await this.#unsubscribe(snapshot.subscriptionId);
			return;
		}

		const retired = this.#subscriptionId;
		const generation = ++this.#generation;
		this.#pageEpoch += 1;
		this.#subscriptionId = snapshot.subscriptionId;
		this.#appUpdates.seed(snapshot.state);
		this.#publish({
			...applyCatalogSnapshot(
				snapshotSessions(snapshot),
				initialCatalog(view),
				view,
				snapshot.sessions.nextCursor,
			),
			historyLoaded: !deferHistory,
		});

		this.#loop = this.#run(stream, generation);

		// Retire the previous subscription only once the new stream is live; a failure or
		// supersession above leaves it untouched.
		if (retired !== undefined) await this.#unsubscribe(retired);
	}

	/**
	 * Apply events until the stream ends, recovering from reset_required through a fresh atomic
	 * snapshot; no polling.
	 *
	 * Recovery stays inline rather than in an async helper: each helper return would add turns
	 * between a replacement stream's reply and consuming it, and a reset_required queued right
	 * behind that reply must retire the page epoch before a page reply that follows it.
	 */
	async #run(stream: AppStream, generation: number): Promise<void> {
		try {
			let current = stream;
			for (;;) {
				for await (const raw of current) {
					if (generation !== this.#generation) return;
					this.#applyEvent(raw);
				}

				// From observing the completion through the unsubscribe, nothing may yield: a page reply
				// queued right behind a reset must find its epoch already retired.
				const result = (await current.completion) as AppObserveResult;
				if (generation !== this.#generation) return;
				if (result.type !== "reset_required" || this.#isClosed()) {
					this.#publish(catalogClosed(this.#state));
					return;
				}

				const retired = this.#beginRecovery();
				if (retired !== undefined) await this.#unsubscribe(retired);
				if (generation !== this.#generation) return;

				const snapshot = await this.#subscribe(this.#state.view);
				if (generation !== this.#generation) {
					await this.#unsubscribe(snapshot.subscriptionId);
					return;
				}

				// A page admitted during recovery belongs to the snapshot being replaced, too.
				this.#pageEpoch += 1;
				this.#subscriptionId = snapshot.subscriptionId;
				this.#appUpdates.seed(snapshot.state);
				this.#publish(recoveredCatalog(this.#state, snapshot));
				try {
					current = await this.#openStream(snapshot);
				} catch (error) {
					await this.#unsubscribe(snapshot.subscriptionId);
					if (this.#subscriptionId === snapshot.subscriptionId) this.#subscriptionId = undefined;
					throw error;
				}
			}
		} catch {
			if (generation !== this.#generation) return;
			this.#publish(catalogClosed(this.#state));
		}
	}

	#applyEvent(raw: unknown): void {
		const received = raw as AppEventEnvelope<{ readonly type: string }>;
		const envelope: AppEventEnvelope = { ...received, event: normalizeAppEvent(received.event) };
		this.#appUpdates.apply(envelope.event);
		this.#publish(applyCatalogEvent(this.#state, envelope));
	}

	/** Retire the page epoch, publish recovering, and return the subscription to release. */
	#beginRecovery(): string | undefined {
		this.#pageEpoch += 1;
		this.#publish(catalogRecovering(this.#state));
		return this.#subscriptionId;
	}

	#subscribe(view: CatalogView, deferHistory = false): Promise<CatalogSnapshot> {
		const limit = this.#pageLimit();
		return this.#connection.request("app.subscribe", {
			...(limit === undefined ? {} : { limit }),
			sessionScope: view === "family" ? "roots" : "flat",
			...(deferHistory ? { includeHistory: false } : {}),
		});
	}

	/**
	 * Not async: callers await the connection's reply directly, so what follows runs in its
	 * continuation. On failure each caller releases the snapshot's subscription itself.
	 */
	#openStream(snapshot: CatalogSnapshot): Promise<AppStream> {
		return this.#connection.observeApp({
			subscriptionId: snapshot.subscriptionId,
			cursor: snapshot.cursor,
		});
	}

	/** Never rejects. Not async: awaiting it takes the same turns as awaiting the request. */
	#unsubscribe(subscriptionId: string): Promise<unknown> {
		return this.#connection.request("app.unsubscribe", { subscriptionId }).catch(() => undefined);
	}

	#requestPage(
		parentSessionId: string | undefined,
		cursor: string | undefined,
	): Promise<CatalogPage> {
		const limit = this.#pageLimit();
		return this.#connection.request("app.catalogPage", {
			...(limit === undefined ? {} : { limit }),
			...(cursor === undefined ? {} : { cursor }),
			scope:
				parentSessionId === undefined
					? { kind: this.#state.view === "family" ? "roots" : "flat" }
					: { kind: "children", parentSessionId },
		});
	}

	/** True while neither a newer subscription nor a snapshot replacement has retired `admission`. */
	#admits(admission: PageAdmission): boolean {
		return admission.generation === this.#generation && admission.pageEpoch === this.#pageEpoch;
	}

	/** True when a newer view transition or close has overtaken transition `request`. */
	#supersedes(request: number): boolean {
		return request !== this.#request || this.#isClosed();
	}

	#publishPage(
		parentSessionId: string | undefined,
		page: CatalogPage,
		admitted: CatalogState["sessions"],
	): void {
		const sessions = new Map(this.#state.sessions);
		for (const descriptor of page.items) {
			const current = sessions.get(descriptor.sessionId);
			// Observation is authoritative after page admission, including names/work changes whose
			// timestamps need not advance. Descriptor identity changes on every applied live update.
			if (current !== undefined && current !== admitted.get(descriptor.sessionId)) continue;
			sessions.set(descriptor.sessionId, descriptor);
		}
		const unresolvedParentIds = catalogUnresolvedParents(sessions);

		if (parentSessionId === undefined) {
			const { nextCursor: _retiredCursor, ...catalog } = this.#state;
			this.#publish({
				...catalog,
				historyLoaded: true,
				sessions,
				unresolvedParentIds,
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
			});
		} else {
			const childPages = new Map(this.#state.childPages);
			childPages.set(
				parentSessionId,
				childPage(page.nextCursor === undefined ? "complete" : "partial", page.nextCursor),
			);
			this.#publish({ ...this.#state, sessions, unresolvedParentIds, childPages });
		}
	}

	#setChildPage(
		parentSessionId: string,
		status: "loading" | "error",
		cursor: string | undefined,
	): void {
		const childPages = new Map(this.#state.childPages);
		childPages.set(parentSessionId, childPage(status, cursor));
		this.#publish({ ...this.#state, childPages });
	}

	/** The single publisher: listeners hear each distinct state once. */
	#publish(state: CatalogState): void {
		if (state === this.#state) return;
		this.#state = state;
		for (const listener of [...this.#listeners]) listener(state);
	}
}

function childPage(status: ChildPage["status"], nextCursor: string | undefined): ChildPage {
	return { status, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

/** The page's Sessions and the loaded executor children the host reported beside it. */
function snapshotSessions(snapshot: CatalogSnapshot): readonly SessionDescriptor[] {
	return [...snapshot.sessions.items, ...(snapshot.executorSessions ?? [])];
}

/**
 * The recovery snapshot replaces root descriptors and every executor child: `executorSessions`
 * lists the children the host still holds loaded, so a child it released while the client was
 * away (its final update missed) must not survive as a working descriptor. Other loaded children
 * (ordinary branches) are kept, and their pages become partial: their cursors belonged to the
 * replaced snapshot.
 */
function recoveredCatalog(state: CatalogState, snapshot: CatalogSnapshot): CatalogState {
	const retainedChildren = [...state.sessions.values()].filter(
		(session) => session.parent !== undefined && session.origin !== "executor",
	);
	const childPages = new Map(
		[...state.childPages.keys()].map(
			(parentSessionId) => [parentSessionId, { status: "partial" as const }] as const,
		),
	);
	return {
		...applyCatalogSnapshot(
			[...retainedChildren, ...snapshotSessions(snapshot)],
			state,
			state.view,
			snapshot.sessions.nextCursor,
		),
		childPages,
	};
}
