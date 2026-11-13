import type {
	AppEventEnvelope,
	AppObserveResponse,
	AppProtocolPort,
	AttachmentSnapshot,
	CommandCompleteResult,
	CommandDescriptor,
	CommandInvokeResult,
	CommandObserveResponse,
	CommandScopeContext,
	FiniteOperationName,
	LeaveIntent,
	OperationMap,
	OperationResult,
	ProtocolError,
	ProtocolRequest,
	ProtocolResponse,
	SessionDescriptor,
	SessionEntry,
	SessionEventEnvelope,
	SessionObserveResponse,
} from "@repo/protocol";
import { PROTOCOL_MINOR, PROTOCOL_VERSION } from "@repo/protocol";
import type { AssetResolver } from "../assets/reader";
import { type FakeAllocators, FakeAppCatalog } from "./app-catalog";
import { FakeAppLaunch } from "./app-launch";
import {
	descendsFrom,
	entriesPage,
	entryAssetResolver,
	familyRootOf,
	listPage,
	searchSessions,
	sessionDescriptor,
	testEntry,
} from "./catalog-pages";
import { FakeCommandCatalog } from "./command-catalog";
import { FakeChoices } from "./fake-choices";
import { FakeItems } from "./fake-items";
import { HeldSends, heldInput, type RecoveredInputOptions } from "./held-sends";
import type { Answer, Input, OperationHandlers, Outcome } from "./operation-types";
import { Adopted, type FakeAnswer, failure, heldAnswer, Pending, response } from "./outcome";
import { createFakeStream, type FakeStream } from "./stream";

type SessionStream = FakeStream<SessionEventEnvelope, OperationMap["session.observe"]["result"]>;

/**
 * Deterministic scriptable fake app implementing `AppProtocolPort`. Speaks
 * only protocol DTOs so it is wire-sufficient by construction. Test scripts
 * drive it through `createSession`, `commitEntry`, and `resetAppStream`.
 */
export class FakeApp implements AppProtocolPort {
	// One ID and one sequence counter for every owner, as a single App issues them.
	#sequence = 0;
	#nextId = 0;
	readonly #allocate: FakeAllocators = {
		nextId: () => ++this.#nextId,
		nextSequence: () => ++this.#sequence,
		currentSequence: () => this.#sequence,
	};
	readonly #apps = new FakeAppCatalog(this.#allocate);
	readonly #commands = new FakeCommandCatalog(this.#allocate.nextId);
	readonly launch = new FakeAppLaunch();
	readonly items = new FakeItems();
	readonly sessions = new Map<string, SessionDescriptor>();
	/** Durable per-session entry log in append order. */
	readonly entries = new Map<string, SessionEntry[]>();
	/** Capability/renderer strings granted on the next session.attach. */
	attachCapabilities: readonly string[] = [];
	attachRenderers: readonly string[] = [];
	/** UI state returned by the next session.attach snapshot. */
	attachUi: AttachmentSnapshot["ui"] = { surfaces: [], pendingInteractions: [] };
	/** Live state returned by the next session.attach snapshot. */
	attachLiveState: AttachmentSnapshot["liveState"] = {
		state: "idle",
		pendingSteerCount: 0,
		pendingFollowupCount: 0,
		assistantText: [],
		toolActivity: [],
	};
	/** Captured session.send message payloads, in arrival order. */
	readonly sentMessages: unknown[] = [];
	/** Scoped Asset bytes for host fixtures; unavailable until a fixture supplies a resolver. */
	/** Serves the entry references of oversized entries; a test replaces it to serve other Assets. */
	resolveAsset: AssetResolver = entryAssetResolver((sessionId) => this.entries.get(sessionId));
	readonly assetIngestInputs: Input<"asset.ingest">[] = [];
	readonly assetIngestResults: OperationMap["asset.ingest"]["result"][] = [];
	sessionSendResult: OperationMap["session.send"]["result"] = { accepted: true };
	sessionSendError: ProtocolError | undefined;
	/** Captured session.send inputs, including their delivery, in arrival order. */
	readonly sendInputs: Input<"session.send">[] = [];
	/** Holds accepted sends like a busy Session queue until the test delivers or discards them. */
	holdSends = false;
	readonly #heldSends = new HeldSends((sessionId, event) => this.emitToSession(sessionId, event));
	/** Attachment ids of `session.withdrawQueued` requests, in arrival order. */
	readonly withdrawnAttachments: string[] = [];
	/** `session.killCall` results by call id; unlisted calls are `not_running`. */
	readonly killCallResults = new Map<string, "killed" | "not_running">();
	/** Captured session.killCall call ids, in arrival order. */
	readonly killedCalls: string[] = [];
	readonly choices = new FakeChoices();
	/** Attachment ids of `session.skipPreparation` requests, in arrival order. */
	readonly skippedPreparations: string[] = [];
	/** What `session.skipPreparation` answers: whether a preparation is waiting. */
	preparingInput = false;
	/** Attachment ids of `session.abort` requests, in arrival order. */
	readonly abortedAttachments: string[] = [];
	/** Intents of `app.leave` requests, in arrival order. */
	readonly leftIntents: LeaveIntent[] = [];
	/** Captured ui.respond calls, in arrival order. */
	readonly respondedInteractions: { requestId: string; value: unknown }[] = [];
	/** Captured session.attach inputs, in arrival order. */
	readonly attachInputs: unknown[] = [];
	readonly appSubscribeInputs: Input<"app.subscribe">[] = [];
	failNextAppUnsubscribeStream = false;
	failNextAppObserve = false;
	readonly catalogPageInputs: Input<"app.catalogPage">[] = [];
	readonly sessionListInputs: Input<"session.list">[] = [];
	readonly sessionSearchInputs: Input<"session.search">[] = [];
	/** Captured ui.overlay transitions, in arrival order. */
	readonly overlayTransitions: Omit<Input<"ui.overlay">, "attachmentId">[] = [];
	/** Captured ui.action inputs, in arrival order; each is answered as delivered. */
	readonly surfaceActions: Input<"ui.action">[] = [];
	/** Captured session.shell inputs, in arrival order. */
	readonly shellRequests: Input<"session.shell">[] = [];
	/** Answers session.shell; a test replaces it to hold or fail a command. */
	shellImpl: (
		input: Input<"session.shell">,
	) => Promise<OperationResult<"session.shell"> | { readonly error: ProtocolError }> =
		async () => ({ entryId: "shell-entry" });
	/** Attachment ids of session.stopShell requests, in arrival order. */
	readonly stoppedShells: string[] = [];
	stopShellResult: OperationResult<"session.stopShell"> = { status: "not_running" };
	/** `session.readOutput` results by `output://<owner>/<outputId>`; unlisted ones are `unavailable`. */
	readonly outputs = new Map<string, OperationResult<"session.readOutput">>();
	/** Captured session.readOutput inputs, in arrival order. */
	readonly outputReads: OperationMap["session.readOutput"]["input"][] = [];
	/** Total finite requests served (protocol-traffic assertions). */
	requestCount = 0;
	/** Captured session.entries inputs, in arrival order. */
	readonly entriesInputs: Input<"session.entries">[] = [];
	/** Scripted failures: the next session.entries request once; every session.attach while set. */
	failNextEntries: ProtocolError | undefined;
	attachFailure: ProtocolError | undefined;
	/** Entry ids the host stores but never serves; see {@link entriesPage}. */
	readonly hiddenEntryIds = new Set<string>();
	/** Entry ids too large for a page, served as descriptors; see {@link entriesPage}. */
	readonly oversizedEntryIds = new Set<string>();
	/** Holds the next session.entries response, items already sliced, until it settles; once. */
	holdEntries: Promise<void> | undefined;
	/** The command catalog's live descriptor map, not a copy: edits apply to later subscriptions. */
	readonly commandDescriptors = this.#commands.descriptors;
	readonly commandSubscriptionScopes: CommandScopeContext[] = [];
	readonly commandCompleteInputs: unknown[] = [];
	readonly commandInvokeInputs: unknown[] = [];
	commandCompleteResult: CommandCompleteResult = {
		ok: true,
		completion: { replace: { start: 0, end: 0 }, suggestions: [] },
	};
	commandInvokeResult: CommandInvokeResult = { ok: true, outcome: { type: "completed" } };
	readonly workspaceCompleteInputs: Input<"workspace.complete">[] = [];
	/** Answers workspace.complete; a test replaces it to script or hold results. */
	workspaceComplete: (
		input: Input<"workspace.complete">,
	) => OperationResult<"workspace.complete"> | Promise<OperationResult<"workspace.complete">> =
		() => ({ entries: [], truncated: false });
	readonly #sessionStreams = new Map<string, SessionStream>();
	readonly #attachments = new Map<string, string>();
	helloCount = 0;
	/** The minor the hello reports; a test lowers it to play a host of an older build. */
	helloMinor: number = PROTOCOL_MINOR;
	readonly #operations: OperationHandlers = {
		"app.hello": () => {
			this.helloCount += 1;
			return { result: { version: PROTOCOL_VERSION, minor: this.helloMinor, capabilities: [] } };
		},
		"app.launch": (input) => this.launch.declare(input),
		"app.checkLaunch": () => this.launch.check(),
		"app.ensureSession": (input) => this.launch.ensure(input),
		"app.subscribe": (input) => {
			this.appSubscribeInputs.push(input);
			return { result: this.#apps.subscribeSnapshot(this.sessions, input, this.launch.state) };
		},
		"app.unsubscribe": (input) => this.#unsubscribeApp(input),
		"app.catalogPage": (input) => {
			this.catalogPageInputs.push(input);
			return { result: listPage(this.sessions, input) };
		},
		"session.list": (input) => {
			this.sessionListInputs.push(input);
			return { result: listPage(this.sessions, input) };
		},
		"session.search": (input) => {
			this.sessionSearchInputs.push(input);
			return { result: searchSessions(this.sessions, input) };
		},
		"command.subscribe": (input) => {
			this.commandSubscriptionScopes.push(input.scope);
			return { result: this.#commands.subscribe() };
		},
		"command.unsubscribe": (input) => {
			this.#commands.unsubscribe(input.subscriptionId);
			return { result: { unsubscribed: true } };
		},
		"command.complete": (input) => {
			this.commandCompleteInputs.push(input);
			return { result: this.commandCompleteResult };
		},
		"command.invoke": (input) => {
			this.commandInvokeInputs.push(input);
			return { result: this.commandInvokeResult };
		},
		"asset.ingest": (input) => {
			this.assetIngestInputs.push(input);
			return {
				result: this.assetIngestResults.shift() ?? {
					v: 1,
					ok: false,
					error: { v: 1, code: "asset_ingest_failed", message: "no fake result" },
				},
			};
		},
		"asset.resolve": (input) => Pending.of(this.resolveAsset(input), (result) => ({ result })),
		"workspace.complete": (input) => {
			this.workspaceCompleteInputs.push(input);
			return Pending.of(this.workspaceComplete(input), (result) => ({ result }));
		},
		"app.leave": ({ intent }) => {
			this.leftIntents.push(intent);
			for (const attachmentId of this.#attachments.keys())
				this.#sessionStreams.get(attachmentId)?.end({ type: "detached" });
			this.#attachments.clear();
			return { result: { left: true } };
		},
		"session.get": ({ sessionId }) => {
			const session = this.sessions.get(sessionId);
			return session === undefined
				? failure("not_found", "session not found")
				: { result: session };
		},
		"session.create": ({ id = "created" }) => ({ result: this.createSession(id) }),
		"session.attach": (input) => this.#attach(input),
		"session.detach": ({ attachmentId }) => {
			if (!this.#attachments.delete(attachmentId))
				return failure("not_found", "attachment not found");
			this.#sessionStreams.get(attachmentId)?.end({ type: "detached" });
			this.#sessionStreams.delete(attachmentId);
			return { result: { detached: true } };
		},
		"session.send": (input) => this.#send(input),
		"session.withdrawQueued": ({ attachmentId }) => {
			const sessionId = this.#attachments.get(attachmentId);
			if (sessionId === undefined) return failure("not_found", "attachment not found");
			this.withdrawnAttachments.push(attachmentId);
			const { withdrawn, returned } = this.#heldSends.discardSession(sessionId);
			return { result: { withdrawn, ...(returned.length > 0 ? { returned } : {}) } };
		},
		"session.abort": ({ attachmentId }) => {
			this.abortedAttachments.push(attachmentId);
			const sessionId = this.#attachments.get(attachmentId);
			if (sessionId !== undefined) this.#heldSends.abort(sessionId);
			return { result: { aborted: true } };
		},
		"session.stop": ({ attachmentId }) => {
			const sessionId = this.#attachments.get(attachmentId);
			if (sessionId !== undefined) this.#heldSends.abort(sessionId);
			return { result: { stopped: true } };
		},
		"session.skipPreparation": ({ attachmentId }) => {
			this.skippedPreparations.push(attachmentId);
			return { result: { skipped: this.preparingInput } };
		},
		"session.killCall": ({ attachmentId, callId }) =>
			this.#whenAttached(attachmentId, () => {
				this.killedCalls.push(callId);
				return { result: { status: this.killCallResults.get(callId) ?? "not_running" } };
			}),
		"session.shell": (input) => this.#whenAttached(input.attachmentId, () => this.#shell(input)),
		"session.stopShell": ({ attachmentId }) =>
			this.#whenAttached(attachmentId, () => {
				this.stoppedShells.push(attachmentId);
				return { result: this.stopShellResult };
			}),
		"session.readOutput": (input) =>
			this.#whenAttached(input.attachmentId, () => {
				this.outputReads.push(input);
				const uri = `output://${input.ownerSessionId}/${input.outputId}`;
				const unstored = { status: "unavailable", message: `${uri} is not stored.` } as const;
				return { result: this.outputs.get(uri) ?? unstored };
			}),
		"session.entries": (input) => this.#entries(input),
		...this.items.handlers(),
		...this.choices.handlers(),
		"ui.overlay": ({ ext, key, transition, instance }) => {
			this.overlayTransitions.push({
				ext,
				key,
				transition,
				...(instance === undefined ? {} : { instance }),
			});
			return { result: { accepted: true } };
		},
		"ui.action": (input) => {
			this.surfaceActions.push(input);
			return { result: { type: "delivered", revision: input.revision } };
		},
		"ui.respond": ({ requestId, value }) => {
			this.respondedInteractions.push({ requestId, value });
			return { result: { type: "already_resolved", outcome: { outcome: "answered", value } } };
		},
	};

	async request<TOperation extends FiniteOperationName, TId extends string>(
		request: ProtocolRequest<TOperation, TId>,
	): Promise<ProtocolResponse<TOperation, TId>> {
		this.requestCount += 1;
		// Own properties only: an inherited name such as `toString` is not an operation.
		const serve = Object.hasOwn(this.#operations, request.op)
			? this.#operations[request.op]
			: undefined;
		const answer =
			serve?.(request.input) ?? failure("unsupported_operation", `unsupported: ${request.op}`);
		if (answer instanceof Adopted) return answer.start((outcome) => response(request.id, outcome));

		// The request's only await: a synchronous outcome answers in the request's own turn, a
		// pending one in the turn after its value arrives, as an App awaiting it would.
		const settled = answer instanceof Pending ? answer.settle(await answer.wait) : answer;
		return response(request.id, settled);
	}

	async observe<TId extends string>(
		request: ProtocolRequest<"session.observe", TId>,
	): Promise<SessionObserveResponse<TId>> {
		const { attachmentId } = request.input;
		const sessionId = this.#attachments.get(attachmentId);
		if (sessionId === undefined)
			return { id: request.id, ...failure("not_found", "attachment not found") };
		const stream: SessionStream = createFakeStream();
		this.#sessionStreams.set(attachmentId, stream);
		return { id: request.id, stream: stream.iterable };
	}

	async observeApp<TId extends string>(
		request: ProtocolRequest<"app.observe", TId>,
	): Promise<AppObserveResponse<TId>> {
		const { subscriptionId, cursor } = request.input;
		if (this.failNextAppObserve) {
			this.failNextAppObserve = false;
			return { id: request.id, ...failure("internal", "app observe failed") };
		}
		const stream = this.#apps.observe(subscriptionId, cursor);
		if (stream === undefined)
			return { id: request.id, ...failure("not_found", "subscription not found") };
		return { id: request.id, stream };
	}

	async observeCommands<TId extends string>(
		request: ProtocolRequest<"command.observe", TId>,
	): Promise<CommandObserveResponse<TId>> {
		const { subscriptionId, cursor } = request.input;
		const stream = this.#commands.observe(subscriptionId, cursor);
		if (stream === undefined)
			return { id: request.id, ...failure("not_found", "command subscription not found") };
		return { id: request.id, stream };
	}

	get commandSubscriptionCount(): number {
		return this.#commands.subscriptionCount;
	}

	emitCommandDelta(upserted: readonly CommandDescriptor[], removed: readonly string[] = []): void {
		this.#commands.emitDelta(upserted, removed);
	}

	resetCommandStreams(): void {
		this.#commands.reset();
	}

	// --- test script drivers ---

	/** Delivers the oldest held send; false when none is held. */
	deliverHeldSend(): boolean {
		return this.#heldSends.settleOldest(true);
	}

	/** Fails the oldest held send `not_delivered`; false when none is held. */
	discardHeldSend(): boolean {
		return this.#heldSends.settleOldest(false);
	}

	get heldSendCount(): number {
		return this.#heldSends.count;
	}

	/** Fails a Session's held sends `not_delivered`, as its queue being discarded would. */
	discardHeldSends(sessionId: string): number {
		return this.#heldSends.discardSession(sessionId).withdrawn;
	}

	/** A failing turn discards a Session's held input; see `HeldSends.fail`. */
	failTurn(sessionId: string, failed: ProtocolError): void {
		this.#heldSends.fail(sessionId, failed);
	}

	/** Holds pending input a resume recovered for `sessionId`, which no send awaits. */
	recoverPendingInput(sessionId: string, text: string, options?: RecoveredInputOptions): void {
		this.#heldSends.recover(sessionId, text, options);
	}

	/** The held steers of `sessionId` missed their turn's last step boundary. */
	promoteHeldSteers(sessionId: string): void {
		this.#heldSends.promote(sessionId);
	}

	/** An `origin: "executor"` Session is a loaded child: snapshots report it, no page lists it. */
	createSession(
		sessionId: string,
		parent?: SessionDescriptor["parent"],
		origin?: SessionDescriptor["origin"],
	): SessionDescriptor {
		const session = {
			...sessionDescriptor(sessionId, familyRootOf(this.sessions, sessionId, parent), parent),
			...(origin ? { origin } : {}),
		};
		this.sessions.set(sessionId, session);
		this.entries.set(sessionId, []);
		this.#apps.emit({ type: "session_created", session });
		return session;
	}

	/**
	 * Append one durable entry, a user message unless `body` gives another entry. Emits
	 * `entries_committed` to live session observations unless `silent` (models commits during a
	 * disconnected gap).
	 */
	commitEntry(
		sessionId: string,
		entryId: string,
		options: { silent?: boolean; body?: Record<string, unknown> } = {},
	): void {
		const log = this.entries.get(sessionId);
		if (log === undefined) throw new Error("unknown session");
		const entry = testEntry(entryId, log[log.length - 1], options.body);
		log.push(entry);
		const session = this.sessions.get(sessionId);
		if (session !== undefined)
			this.sessions.set(sessionId, { ...session, latestCommitted: { sessionId, entryId } });
		if (options.silent === true) return;
		this.emitToSession(sessionId, {
			type: "entries_committed",
			anchor: { sessionId, entryId },
			entry,
		});
	}

	/** Conclude every session observation for one session with reset_required. */
	resetSessionStreams(sessionId: string): void {
		const reset = { type: "reset_required", sessionId, reason: "cursor_expired" } as const;
		for (const [attachmentId, streamSessionId] of this.#attachments)
			if (streamSessionId === sessionId) this.#sessionStreams.get(attachmentId)?.end(reset);
	}

	get attachmentCount(): number {
		return this.#attachments.size;
	}

	get subscriptionCount(): number {
		return this.#apps.subscriptionCount;
	}

	updateSession(sessionId: string, entryId: string): void {
		this.#apps.announce(this.sessions, sessionId, { latestCommitted: { sessionId, entryId } });
	}

	/** Names `sessionId` and announces the renamed descriptor, as a `session.rename` does. */
	renameSession(sessionId: string, name: string): void {
		this.#apps.announce(this.sessions, sessionId, { name });
	}

	/** True once at least one live observation exists for the session. */
	hasObservation(sessionId: string): boolean {
		for (const [attachmentId, streamSessionId] of this.#attachments) {
			if (streamSessionId === sessionId && this.#sessionStreams.has(attachmentId)) return true;
		}
		return false;
	}

	/** Push one session event (including future-vocabulary shapes) to every live observation of the session. */
	emitToSession(sessionId: string, event: SessionEventEnvelope["event"]): void {
		for (const [attachmentId, streamSessionId] of this.#attachments) {
			if (streamSessionId !== sessionId) continue;
			if (this.#sessionStreams.has(attachmentId)) this.emitSessionEvent(attachmentId, event);
		}
	}

	emitSessionEvent(attachmentId: string, event: SessionEventEnvelope["event"]): void {
		const stream = this.#sessionStreams.get(attachmentId);
		if (stream === undefined) throw new Error("no observation for attachment");
		stream.push({
			sessionId: this.#attachments.get(attachmentId) ?? "unknown",
			streamId: "s1",
			sequence: this.#allocate.nextSequence(),
			timestamp: "2026-01-01T00:00:00.000Z",
			event,
		});
	}

	endSessionStream(attachmentId: string, result: OperationMap["session.observe"]["result"]): void {
		this.#sessionStreams.get(attachmentId)?.end(result);
	}

	/** Conclude all app observations with reset_required and rotate the stream id. */
	resetAppStream(): void {
		this.#apps.reset();
	}

	/** Push one app catalog event (including future-vocabulary shapes) to live streams. */
	emitAppEvent(event: AppEventEnvelope["event"]): void {
		if (event.type === "app_state_updated") this.launch.state = event.state;
		this.#apps.emit(event);
	}

	#unsubscribeApp({ subscriptionId }: Input<"app.unsubscribe">): Outcome<"app.unsubscribe"> {
		const failStream = this.failNextAppUnsubscribeStream;
		if (!this.#apps.unsubscribe(subscriptionId, failStream))
			return failure("not_found", "subscription not found");
		if (failStream) this.failNextAppUnsubscribeStream = false;
		return { result: { unsubscribed: true } };
	}

	#attach(input: Input<"session.attach">): Outcome<"session.attach"> {
		this.attachInputs.push(input);
		if (this.attachFailure !== undefined) return { error: this.attachFailure };
		const { sessionId, preview } = input;
		const session = this.sessions.get(sessionId);
		if (session === undefined) return failure("not_found", "session not found");
		if (preview !== undefined && !descendsFrom(this.sessions, sessionId, preview.of))
			return failure(
				"forbidden",
				`Session ${sessionId} is not ${preview.of} or a descendant of it`,
			);
		const attachmentId = `att-${this.#allocate.nextId()}`;
		this.#attachments.set(attachmentId, sessionId);
		const snapshot: AttachmentSnapshot = {
			attachmentId,
			capabilities: this.attachCapabilities,
			renderers: this.attachRenderers,
			session,
			liveState: { ...this.attachLiveState, pendingInputs: this.#heldSends.list(sessionId) },
			ui: this.attachUi,
			cursor: `cur-${sessionId}`,
		};
		return { result: snapshot };
	}

	/** Accepts a send at once, or, while `holdSends`, once the test delivers or discards it. */
	#send(input: Input<"session.send">): Answer<"session.send"> {
		const sessionId = this.#attachments.get(input.attachmentId);
		if (sessionId === undefined) return failure("not_found", "attachment not found");
		if (this.sessionSendError !== undefined)
			return failure(this.sessionSendError.code, this.sessionSendError.message);
		this.sentMessages.push(input.message);
		this.sendInputs.push(input);
		if (!this.holdSends) return { result: this.sessionSendResult };

		return new Adopted((respond) =>
			this.#heldSends.hold(sessionId, heldInput(input), (outcome) =>
				respond(heldAnswer(outcome, this.sessionSendResult)),
			),
		);
	}

	#shell(input: Input<"session.shell">): Answer<"session.shell"> {
		this.shellRequests.push(input);
		return Pending.of(this.shellImpl(input), (result) =>
			"error" in result ? failure(result.error.code, result.error.message) : { result },
		);
	}

	/** A scripted failure answers at once; a page waits for `holdEntries`, slicing before it. */
	#entries(input: Input<"session.entries">): Answer<"session.entries"> {
		this.entriesInputs.push(input);
		const failed = this.failNextEntries;
		this.failNextEntries = undefined;
		if (failed !== undefined) return failure(failed.code, failed.message);

		const log = this.entries.get(input.sessionId) ?? [];
		const page = entriesPage(log, input, this.hiddenEntryIds, this.oversizedEntryIds);
		const hold = this.holdEntries;
		this.holdEntries = undefined;
		return Pending.of(hold, () => ({ result: { ...page, total: log.length } }));
	}

	/** Serves an attachment-scoped operation, or fails `not_found` for an unknown attachment. */
	#whenAttached<T>(attachmentId: string, serve: () => FakeAnswer<T>): FakeAnswer<T> {
		if (!this.#attachments.has(attachmentId)) return failure("not_found", "attachment not found");
		return serve();
	}
}
