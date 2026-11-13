import type {
	CommandCatalogDelta,
	CommandDescriptor,
	CommandSubscribeResult,
	OperationMap,
} from "@repo/protocol";
import { decodeCursor } from "./catalog-pages";
import { createFakeStream, type FakeStream } from "./stream";

type CommandStream = FakeStream<CommandCatalogDelta, OperationMap["command.observe"]["result"]>;

/**
 * Owns the fake app's command catalog: its descriptors, revision, subscriptions, and their live
 * delta observations. A cursor older than the current revision observes `cursor_expired`.
 */
export class FakeCommandCatalog {
	/** Current descriptors by command ID; tests may edit it directly before a subscription. */
	readonly descriptors = new Map<string, CommandDescriptor>();
	readonly #nextId: () => number;
	readonly #subscriptions = new Set<string>();
	readonly #streams = new Map<string, CommandStream>();
	#revision = 0;

	constructor(nextId: () => number) {
		this.#nextId = nextId;
	}

	get subscriptionCount(): number {
		return this.#subscriptions.size;
	}

	/** Opens a subscription with a snapshot of the current descriptors and a cursor at its revision. */
	subscribe(): CommandSubscribeResult {
		const subscriptionId = `command-sub-${this.#nextId()}`;
		this.#subscriptions.add(subscriptionId);
		return {
			subscriptionId,
			snapshot: {
				catalogRevision: `catalog-${this.#revision}`,
				commands: [...this.descriptors.values()],
			},
			cursor: JSON.stringify([subscriptionId, this.#revision]),
		};
	}

	/** Retires a subscription and ends its observation `unsubscribed`; unknown IDs are ignored. */
	unsubscribe(subscriptionId: string): void {
		this.#subscriptions.delete(subscriptionId);
		this.#streams.get(subscriptionId)?.end({ type: "unsubscribed" });
		this.#streams.delete(subscriptionId);
	}

	/**
	 * Opens a delta observation, or one already ended `reset_required` when the cursor belongs to
	 * another subscription or an older revision. Undefined when the subscription is unknown.
	 */
	observe(subscriptionId: string, cursor: string): CommandStream["iterable"] | undefined {
		if (!this.#subscriptions.has(subscriptionId)) return undefined;

		const stream: CommandStream = createFakeStream();
		const decoded = decodeCursor(cursor);
		if (decoded === undefined || decoded[0] !== subscriptionId || decoded[1] < this.#revision) {
			stream.end({
				type: "reset_required",
				reason: decoded?.[0] === subscriptionId ? "cursor_expired" : "stream_changed",
				catalogRevision: `catalog-${this.#revision}`,
			});
		} else this.#streams.set(subscriptionId, stream);
		return stream.iterable;
	}

	/** Applies one revision to the descriptors and pushes it as a delta to every live observation. */
	emitDelta(upserted: readonly CommandDescriptor[], removed: readonly string[]): void {
		const fromRevision = `catalog-${this.#revision}`;
		for (const command of upserted) this.descriptors.set(command.id, command);
		for (const id of removed) this.descriptors.delete(id);
		const toRevision = `catalog-${++this.#revision}`;
		for (const [subscriptionId, stream] of this.#streams)
			stream.push({
				type: "delta",
				fromRevision,
				toRevision,
				upserted,
				removed,
				cursor: JSON.stringify([subscriptionId, this.#revision]),
			});
	}

	/** Concludes every observation `reset_required`, as a restarted command catalog would. */
	reset(): void {
		for (const stream of this.#streams.values())
			stream.end({
				type: "reset_required",
				reason: "stream_changed",
				catalogRevision: `catalog-${this.#revision}`,
			});
		this.#streams.clear();
	}
}
