import {
	type AppNotice,
	type AppState,
	type CollectionId,
	type CollectionQuery,
	type CommandScopeContext,
	type ItemChangeResult,
	type LeaveIntent,
	type OperationMap,
	operationAddress,
	type SessionFamilyPage,
	type SessionPage,
} from "@repo/protocol";
import { CommandCatalogClient } from "../catalogs/command-client";
import { SessionCatalog } from "../catalogs/session-catalog";
import type { CatalogState } from "../catalogs/sessions";
import type { CollectionView } from "../collections/contracts";
import { CollectionViewImpl } from "../collections/view";
import { Connection, type Handshake, type HelloOutcome } from "../connection/connection";
import type { FramedConnection } from "../connection/transport";
import { AppUpdates } from "./app-updates";
import { SessionAttachment } from "./attachment";
import type { CatalogListener, ClientOptions, SessionPreparation } from "./contracts";
import { EnsuredSession } from "./ensured-session";
import { FamilyRoutes } from "./family-routes";
import { type SessionItems, sessionItems } from "./items";
import { systemClock } from "./reattach";
import { type RouteLease, SessionRoutes } from "./routes";

/**
 * Headless protocol client: a negotiated home connection, a live no-polling session catalog, and
 * per-session attachments with gap-free observation. With {@link ClientOptions.open} each Session
 * family it touches gets a connection of its own and every operation goes where its address says;
 * without it everything shares the home connection. The session catalog arbitrates its own
 * transitions; the client owns the connections, the closed flag, attachments, command catalogs,
 * and close order.
 */
export class Client {
	readonly #home: Connection;
	/** Absent without {@link ClientOptions.open}, when every operation uses the home connection. */
	readonly #routes: SessionRoutes | undefined;
	readonly #options: ClientOptions;
	readonly #catalog: SessionCatalog;
	readonly #appUpdates = new AppUpdates();
	/** Started attachments not yet detached, each holding its route; close detaches what remains. */
	readonly #attachments = new Map<SessionAttachment, RouteLease>();
	readonly #family: FamilyRoutes;
	readonly #restartListeners = new Set<() => void>();
	readonly #ensured = new EnsuredSession((sessionId, root) =>
		this.#family.acquire(sessionId, root),
	);
	readonly #commandCatalogs = new Set<CommandCatalogClient>();
	#hello: HelloOutcome | undefined;
	#launched: OperationMap["app.launch"]["result"] | undefined;
	#closed = false;
	#lost: { readonly reason?: string } | undefined;
	readonly #lossListeners = new Set<(reason?: string) => void>();
	#closing: Promise<void> | undefined;

	/** Live views of the collections the host serves for the Sessions this client is attached to. */
	readonly collections = {
		/**
		 * A live view of a collection of `sessionId`, which this client must be attached to and whose
		 * host advertises the collection (`SessionAttachment.state.collections`). The view belongs to
		 * the caller, which closes it; it asks through the attachment's current id and connection,
		 * so it survives a re-attach.
		 */
		open: (sessionId: string, collection: CollectionId, query: CollectionQuery): CollectionView =>
			this.#openCollection(sessionId, collection, query),
	};

	private constructor(link: FramedConnection, options: ClientOptions) {
		const { open } = options;
		this.#home = new Connection(
			link,
			open === undefined
				? undefined
				: {
						open: () => open({ type: "home" }),
						restore: (handshake) => this.#restore(handshake),
					},
		);
		this.#home.onRestart(() => this.#fireRestart());
		this.#routes =
			open === undefined
				? undefined
				: new SessionRoutes({
						open,
						declare: (handshake) => this.#declareRoute(handshake),
						updates: this.#appUpdates,
						onRestart: () => this.#fireRestart(),
					});
		this.#family = new FamilyRoutes({
			home: this.#home,
			routes: this.#routes,
			catalogRoot: (sessionId) => this.#catalog.state.sessions.get(sessionId)?.familyRootSessionId,
			askRoot: async (sessionId) =>
				(await this.request("session.get", { sessionId })).familyRootSessionId,
		});
		this.#options = options;
		this.#catalog = new SessionCatalog(
			this.#home,
			options.catalogView ?? "flat",
			() => options.pageLimit,
			() => this.#closed,
			this.#appUpdates,
		);
		this.#home.onClose((reason) => {
			if (this.#closed) return;
			this.#closed = true;
			this.#lost = reason === undefined ? {} : { reason };
			for (const listener of this.#lossListeners) notifyLoss(listener, reason);
			this.#lossListeners.clear();
		});
	}

	/** Connect: hello-before-anything, then an app catalog subscription.
	 * Failure-atomic: any initialization failure rolls back the subscription
	 * and closes the connection before the error propagates. */
	static async connect(link: FramedConnection, options: ClientOptions = {}): Promise<Client> {
		const client = new Client(link, options);

		try {
			const { hello, launched } = await client.#declare(client.#home);
			client.#hello = hello;
			client.#launched = launched;
			if (launched?.type === "refused") return client;
			await client.#catalog.start(options.deferCatalogHistory === true);
		} catch (error) {
			client.#closed = true;
			const retiring = client.#catalog.retireSubscription();
			if (retiring !== undefined) await retiring;
			client.#catalog.markClosed();
			await client.#home.close();
			throw error;
		}

		return client;
	}

	/** Hello, then the launch when the options declare one; a refused launch is returned, not thrown. */
	async #declare(handshake: Handshake): Promise<{
		readonly hello: HelloOutcome;
		readonly launched?: OperationMap["app.launch"]["result"];
	}> {
		const { capabilities, client, launch } = this.#options;
		const hello = await handshake.hello({
			...(capabilities === undefined ? {} : { capabilities }),
			...(client === undefined ? {} : { client }),
		});
		if (launch === undefined) return { hello };
		return { hello, launched: await handshake.request("app.launch", { launch }) };
	}

	/** Repeats hello and launch on the home connection that replaced a lost one. */
	async #restore(handshake: Handshake): Promise<void> {
		const { hello, launched } = await this.#declare(handshake);
		this.#hello = hello;
		this.#launched = launched;
		if (launched?.type === "refused") throw new Error(`launch refused: ${launched.message}`);
	}

	/** Hello and launch on a Session route's connection, which has no client-wide state to update. */
	async #declareRoute(handshake: Handshake): Promise<void> {
		const { launched } = await this.#declare(handshake);
		if (launched?.type === "refused") throw new Error(`launch refused: ${launched.message}`);
	}

	#fireRestart(): void {
		for (const listener of [...this.#restartListeners]) listener();
	}

	/**
	 * The host lost a worker, or moved a Session, and this client is reconnecting that route's
	 * connection: every attachment on it resets, and requests in flight on it fail; other routes are
	 * untouched. Needs {@link ClientOptions.open}; without it a lost worker is a lost connection.
	 */
	onRestart(listener: () => void): () => void {
		this.#restartListeners.add(listener);
		return () => this.#restartListeners.delete(listener);
	}

	/** Unexpected terminal loss, independent of attachments; late listeners receive it too. */
	onConnectionLost(listener: (reason?: string) => void): () => void {
		if (this.#lost !== undefined) notifyLoss(listener, this.#lost.reason);
		else if (!this.#closed) this.#lossListeners.add(listener);
		return () => this.#lossListeners.delete(listener);
	}

	get hello(): HelloOutcome {
		if (this.#hello === undefined) throw new Error("client is not connected");
		return this.#hello;
	}

	get catalog(): CatalogState {
		return this.#catalog.state;
	}

	/** Latest host app state; absent when the App supplies no launch seam. */
	get appState(): AppState | undefined {
		return this.#appUpdates.state;
	}

	/**
	 * The app state describing `sessionId`: what its route's launch published last, which names that
	 * Session in `nextSession`, else {@link appState}. Changes reach `onAppStateChange`.
	 */
	appStateOf(sessionId: string): AppState | undefined {
		const root = this.#family.knownRoot(sessionId);
		return (root === undefined ? undefined : this.#appUpdates.route(root)) ?? this.appState;
	}

	/** Called for whole app-state replacements, including reset snapshots, and Session route changes. */
	onAppStateChange(listener: (state: AppState | undefined) => void): () => void {
		return this.#appUpdates.onState(listener);
	}

	/** Drains the newest 32 held notices synchronously to the first listener. */
	onNotice(listener: (notice: AppNotice) => void): () => void {
		return this.#appUpdates.onNotice(listener);
	}

	/** The answer to the launch declared with `ClientOptions.launch`; undefined when none was. */
	get launched(): OperationMap["app.launch"]["result"] | undefined {
		return this.#launched;
	}

	/**
	 * Check the policy of the launch. Each connection declares its own launch and the host keeps what
	 * a launch decides on that connection, such as the refusal found when its Session opened, so
	 * once `ensureSession` is ready the check goes where the Session's route is (see
	 * {@link EnsuredSession}).
	 */
	checkLaunch(): Promise<OperationMap["app.checkLaunch"]["result"]> {
		return this.#ensured.check() ?? this.request("app.checkLaunch", {});
	}

	/**
	 * Ensure the launch's Session on the connection of the id the client chose for it; see
	 * {@link EnsuredSession}.
	 */
	ensureSession(
		input: OperationMap["app.ensureSession"]["input"] = {},
	): Promise<OperationMap["app.ensureSession"]["result"]> {
		if (this.#routes === undefined) return this.request("app.ensureSession", input);
		return this.#ensured.ensure(input);
	}

	/** @internal Starts ensure; `sent` resolves only after its request is written to the connection. */
	startEnsuringSession(input: OperationMap["app.ensureSession"]["input"] = {}): SessionPreparation {
		const written = Promise.withResolvers<void>();
		const done =
			this.#routes === undefined
				? this.#home.request("app.ensureSession", input, written)
				: this.#ensured.ensure(input, written);
		// Observe early failure while a frontend awaits sent before loading its presentation.
		void done.catch(written.reject);
		return { sent: written.promise, done };
	}

	onCatalogChange(listener: CatalogListener): () => void {
		return this.#catalog.onChange(listener);
	}

	/**
	 * Explicit user-driven reads; never used internally for discovery. The operation goes to the
	 * connection its address names: an attachment's, a Session's family, the family of the id a
	 * Session is created under, or home.
	 */
	request<TOperation extends Parameters<Connection["request"]>[0]>(
		op: TOperation,
		input: OperationMap[TOperation]["input"],
	): Promise<OperationMap[TOperation]["result"]> {
		const route = this.#routeOf(op, input);
		// Not async on the home path: the common request takes no extra turn.
		if (route === undefined) return this.#send(this.#home, op, input);
		return route.then(async ({ connection, release }) => {
			try {
				return await this.#send(connection, op, input);
			} finally {
				release();
			}
		});
	}

	/**
	 * The item operations of the Session `sessionId`: listing, reading, answering and dismissing
	 * its open items. They need no attachment, so a client answers a Session it has not opened.
	 */
	items(sessionId: string): SessionItems {
		return sessionItems(
			this,
			() => sessionId,
			undefined,
			(id, itemId, result) => this.#itemChanged(id, itemId, result),
		);
	}

	#itemChanged(sessionId: string, itemId: string, result: ItemChangeResult): void {
		for (const attachment of this.#attachments.keys())
			attachment.itemChanged(sessionId, itemId, result);
	}

	#send<TOperation extends Parameters<Connection["request"]>[0]>(
		connection: Connection,
		op: TOperation,
		input: OperationMap[TOperation]["input"],
	): Promise<OperationMap[TOperation]["result"]> {
		return this.#family.learn(op, connection.request(op, input));
	}

	/**
	 * The route `op` addresses (see `operationAddress`, which the worker's role gate reads too),
	 * undefined for the home connection. An attachment's route is held again for the request, so a
	 * final detach cannot close it under the request.
	 */
	#routeOf(
		op: Parameters<Connection["request"]>[0],
		input: unknown,
	): Promise<RouteLease> | undefined {
		if (this.#routes === undefined) return undefined;
		const address = operationAddress(op, input);
		switch (address.kind) {
			case "attachment": {
				const lease = this.#attachmentLease(address.attachmentId);
				return lease === undefined ? undefined : Promise.resolve(lease.hold());
			}
			case "created":
			case "session":
				return this.#family.forAddress(op, address);
			case "connection":
			case "none":
				return undefined;
		}
	}

	/**
	 * Ends every attachment this client holds on the host at once, on every connection it has open.
	 * With `detach` each Session keeps running its work; with `stop` the Session this client was
	 * the last to attend is stopped so a later open offers recovery. Resolves once every connection's
	 * host has committed that; the attachments are then over, and `close` still ends the connections.
	 * A host commits a leave for its own connection only, so a leave that fails on one connection
	 * rejects, after every connection has answered, with the first failure: the attachments of that
	 * connection stay as they were, those of the connections that committed have ended, and closing
	 * the connections detaches what remains.
	 */
	async leave(intent: LeaveIntent): Promise<void> {
		const connections = [this.#home, ...((await this.#routes?.connections()) ?? [])];
		const answers = await Promise.allSettled(
			connections.map((connection) => connection.request("app.leave", { intent })),
		);
		const failed = answers.find((answer) => answer.status === "rejected");
		if (failed !== undefined) {
			const failure: unknown = failed.reason;
			throw failure;
		}
	}

	/**
	 * Open one scoped, revision-pinned canonical command catalog. A scope that names an attachment
	 * lives on that attachment's connection; any other on the home connection.
	 */
	async subscribeCommands(scope: CommandScopeContext = {}): Promise<CommandCatalogClient> {
		if (this.#closed) throw new Error("client is closed");

		const commands = await CommandCatalogClient.create(
			this.#home,
			({ attachmentId }) => this.#attachmentConnection(attachmentId),
			scope,
			(catalog) => this.#commandCatalogs.delete(catalog),
		);

		if (this.#closed) {
			await commands.close();
			throw new Error("client is closed");
		}

		this.#commandCatalogs.add(commands);
		return commands;
	}

	#openCollection(
		sessionId: string,
		collection: CollectionId,
		query: CollectionQuery,
	): CollectionView {
		const attachment = [...this.#attachments.keys()].find((held) => held.sessionId === sessionId);
		if (attachment === undefined) throw new Error(`not attached to session ${sessionId}`);
		if (!attachment.state.collections.includes(collection))
			throw new Error(`the host does not serve the ${collection} collection for ${sessionId}`);

		const clock = this.#options.clock ?? systemClock;
		return new CollectionViewImpl(
			{
				// Async, so a detached attachment rejects like any failed request: the view's
				// cleanup observes rejections, not a synchronous throw.
				request: async (op, input) => {
					const connection = this.#attachmentConnection(attachment.attachmentId);
					if (connection === undefined) throw new Error(`session ${sessionId} is detached`);
					// The spread of a generic `Omit` is not assignable to the operation's input type, though it is.
					return connection.request(op, {
						attachmentId: attachment.attachmentId,
						...input,
					} as OperationMap[typeof op]["input"]);
				},
				sleep: (ms, signal) => clock.sleep(ms, signal),
			},
			collection,
			query,
		);
	}

	/** The connection of the attachment `attachmentId` names; home for a scope that names none. */
	#attachmentConnection(attachmentId: string | undefined): Connection | undefined {
		if (attachmentId === undefined) return this.#home;
		return this.#attachmentLease(attachmentId)?.connection;
	}

	/** The hold the attachment `attachmentId` has on its route; undefined when it is not attached. */
	#attachmentLease(attachmentId: string): RouteLease | undefined {
		for (const [attachment, lease] of this.#attachments)
			if (attachment.attachmentId === attachmentId) return lease;
		return undefined;
	}

	setCatalogView(view: "flat" | "family"): Promise<void> {
		return this.#catalog.setView(view);
	}

	loadCatalogPage(parentSessionId?: string): Promise<void> {
		return this.#catalog.loadPage(parentSessionId);
	}

	searchSessions(
		input: OperationMap["session.search"]["input"],
	): Promise<OperationMap["session.search"]["result"]> {
		return this.#home.request("session.search", input);
	}

	searchFamilies(
		query: string,
		options: { readonly limit?: number; readonly cursor?: string } = {},
	): Promise<SessionFamilyPage> {
		// The request discriminator selects the family page member of the result union.
		return this.searchSessions({ query, mode: "family", ...options }) as Promise<SessionFamilyPage>;
	}

	searchFlatSessions(
		query: string,
		options: {
			readonly limit?: number;
			readonly cursor?: string;
			readonly familyRootSessionId?: string;
		} = {},
	): Promise<SessionPage> {
		// The request discriminator selects the flat page member of the result union.
		return this.searchSessions({ query, mode: "flat", ...options }) as Promise<SessionPage>;
	}

	/**
	 * Attaches `sessionId` on the connection of its family. `familyRootSessionId` says which family
	 * when the caller knows; otherwise the client uses what it has been told of the Session, its
	 * catalog, or asks home.
	 */
	async attach(
		sessionId: string,
		input?: Omit<OperationMap["session.attach"]["input"], "sessionId"> & {
			readonly familyRootSessionId?: string;
		},
	): Promise<SessionAttachment> {
		const { familyRootSessionId: hint, ...attachInput } = input ?? {};
		const lease = await this.#family.lease(sessionId, hint);
		if (this.#ensured.holds(this.#family.knownRoot(sessionId) ?? sessionId))
			this.#ensured.release();
		const attachment = new SessionAttachment(
			lease.connection,
			this.#options,
			sessionId,
			{ renderers: [], ...attachInput },
			(retired, fresh) => {
				for (const catalog of this.#commandCatalogs) catalog.replaceAttachment(retired, fresh);
			},
			async (retired) => {
				this.#releaseWhenDetached(attachment);
				// Every scoped catalog finishes closing before the first failure propagates.
				const closes = await Promise.allSettled(
					[...this.#commandCatalogs].map((catalog) => catalog.closeAttachment(retired)),
				);
				const failed = closes.find((close) => close.status === "rejected");
				if (failed !== undefined) {
					const failure: unknown = failed.reason;
					throw failure;
				}
			},
			(id, itemId, result) => this.#itemChanged(id, itemId, result),
		);
		try {
			await attachment.start();
		} catch (error) {
			lease.release();
			throw error;
		}
		this.#attachments.set(attachment, lease);
		return attachment;
	}

	/**
	 * Forgets `attachment` once its detach has settled, and lets go of its route. A detached
	 * attachment holds its Session's whole state, and keeping it until the client closes grew a
	 * long-lived frontend with every Session it showed; keeping it until then lets `close` join a
	 * detach still in flight.
	 */
	#releaseWhenDetached(attachment: SessionAttachment): void {
		const release = () => {
			this.#attachments.get(attachment)?.release();
			this.#attachments.delete(attachment);
		};
		// Called from inside the attachment's detach, before `detach()` has memoized its promise; a
		// later microtask reads the memoized promise instead of starting a second teardown.
		queueMicrotask(() => {
			attachment.detach().then(release, release);
		});
	}

	/** Every call joins owned teardown; child close/detach failures remain best-effort. */
	close(): Promise<void> {
		this.#closing ??= this.#close();
		return this.#closing;
	}

	async #close(): Promise<void> {
		this.#closed = true;
		this.#lossListeners.clear();

		await this.#catalog.settleTransitions();

		for (const commands of [...this.#commandCatalogs])
			await commands.close().catch(() => undefined);
		this.#commandCatalogs.clear();

		for (const attachment of [...this.#attachments.keys()]) {
			await attachment.detach().catch(() => undefined);
		}
		this.#attachments.clear();
		this.#ensured.release();

		const retiring = this.#catalog.retireSubscription();
		if (retiring !== undefined) await retiring;
		this.#catalog.markClosed();

		// The catalog loop ends only once the connection closes its stream.
		await this.#routes?.close();
		await this.#home.close();
		await this.#catalog.loop;
		this.#appUpdates.clear();
	}
}

/** Consumer observers must not interrupt terminal request/stream settlement. */
function notifyLoss(listener: (reason?: string) => void, reason?: string): void {
	try {
		listener(reason);
	} catch {
		// Observational callbacks have no authority over connection cleanup.
	}
}
