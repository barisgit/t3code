import type {
	AppEventEnvelope,
	AppState,
	AppSubscribeResult,
	OperationMap,
	SessionDescriptor,
} from "@repo/protocol";
import {
	decodeCursor,
	loadedExecutorSessions,
	type SessionTable,
	subscribePage,
} from "./catalog-pages";
import { createFakeStream, type FakeStream } from "./stream";

/**
 * The ID and sequence counters a fake app shares across its owners, so subscription, attachment
 * and stream IDs, and app and session event sequences, interleave exactly as one App would issue them.
 */
export interface FakeAllocators {
	nextId(): number;
	nextSequence(): number;
	/** The last sequence issued, without advancing it. */
	currentSequence(): number;
}

type AppStream = FakeStream<AppEventEnvelope, OperationMap["app.observe"]["result"]>;

/**
 * Owns the fake app's catalog subscriptions, their live observations, and the replay log of the
 * current app stream. A reset rotates the stream ID, so older cursors observe `stream_changed`.
 */
export class FakeAppCatalog {
	readonly #allocate: FakeAllocators;
	readonly #subscriptions = new Set<string>();
	readonly #streams = new Map<string, AppStream>();
	readonly #replay: AppEventEnvelope[] = [];
	#streamId = "app-stream-1";

	constructor(allocate: FakeAllocators) {
		this.#allocate = allocate;
	}

	get subscriptionCount(): number {
		return this.#subscriptions.size;
	}

	/** Opens a subscription whose cursor resumes after every event emitted so far. */
	subscribe(): { readonly subscriptionId: string; readonly cursor: string } {
		const subscriptionId = `sub-${this.#allocate.nextId()}`;
		this.#subscriptions.add(subscriptionId);
		return {
			subscriptionId,
			cursor: JSON.stringify([this.#streamId, this.#allocate.currentSequence()]),
		};
	}

	/** Capture the cursor with the first durable page and optional launch state. */
	subscribeSnapshot(
		sessions: SessionTable,
		input: OperationMap["app.subscribe"]["input"],
		state: AppState | undefined,
	): AppSubscribeResult {
		const { subscriptionId, cursor } = this.subscribe();
		const sessionScope = input.sessionScope ?? "flat";
		const executorSessions = loadedExecutorSessions(sessions);
		return {
			subscriptionId,
			cursor,
			sessionScope,
			sessions:
				input.includeHistory === false
					? { items: [] }
					: subscribePage(sessions, sessionScope, input.limit),
			...(executorSessions.length === 0 ? {} : { executorSessions }),
			...(state === undefined ? {} : { state }),
		};
	}

	/**
	 * Retires a subscription and concludes its observation, `unsubscribed` or failing when
	 * `failStream`. False when the subscription is unknown.
	 */
	unsubscribe(subscriptionId: string, failStream: boolean): boolean {
		if (!this.#subscriptions.delete(subscriptionId)) return false;

		const stream = this.#streams.get(subscriptionId);
		if (failStream) stream?.fail(new Error("app stream failed"));
		else stream?.end({ type: "unsubscribed" });
		this.#streams.delete(subscriptionId);
		return true;
	}

	/**
	 * Opens an observation replaying events after `cursor`, or one already ended `reset_required`
	 * when the cursor is invalid or belongs to another app stream. Undefined when the subscription
	 * is unknown.
	 */
	observe(subscriptionId: string, cursor: string): AppStream["iterable"] | undefined {
		if (!this.#subscriptions.has(subscriptionId)) return undefined;

		const stream: AppStream = createFakeStream();
		// As in the App: a cursor it cannot decode has expired, a decoded one of another stream changed.
		const decoded = decodeCursor(cursor);
		if (decoded === undefined || decoded[0] !== this.#streamId) {
			const reason = decoded === undefined ? "cursor_expired" : "stream_changed";
			stream.end({ type: "reset_required", reason });
			return stream.iterable;
		}
		for (const envelope of this.#replay) {
			if (envelope.sequence > decoded[1]) stream.push(envelope);
		}
		this.#streams.set(subscriptionId, stream);
		return stream.iterable;
	}

	/** Patches a listed Session's descriptor and announces the result as `session_updated`. */
	announce(
		sessions: Map<string, SessionDescriptor>,
		sessionId: string,
		patch: Partial<SessionDescriptor>,
	): void {
		const previous = sessions.get(sessionId);
		if (previous === undefined) throw new Error("unknown session");
		const session = { ...previous, ...patch };
		sessions.set(sessionId, session);
		this.emit({ type: "session_updated", session });
	}

	/** Records one event for replay and pushes it to every live observation. */
	emit(event: AppEventEnvelope["event"]): void {
		const envelope: AppEventEnvelope = {
			appStreamId: this.#streamId,
			sequence: this.#allocate.nextSequence(),
			timestamp: "2026-01-01T00:00:00.000Z",
			event,
		};
		this.#replay.push(envelope);
		for (const stream of this.#streams.values()) stream.push(envelope);
	}

	/** Concludes every observation `reset_required` and rotates the stream ID, dropping the replay log. */
	reset(): void {
		this.#streamId = `app-stream-${this.#allocate.nextId()}`;
		this.#replay.length = 0;
		for (const stream of this.#streams.values()) {
			stream.end({ type: "reset_required", reason: "stream_changed" });
		}
		this.#streams.clear();
	}
}
