import type { Json } from "@repo/data";
import { AttendanceLifetimes, type CloseOptions, type Session } from "@repo/session-model";
import { jsonBytes } from "../connection";
import type { SessionAttachment } from "../contracts/operations";
import { RemoteError } from "../frames";
import { untilAborted } from "./abort";

/** The handles one served connection owns. The token never determines scope or Session reach. */
export class Attachments {
	readonly #lifetimes = new AttendanceLifetimes();
	readonly #open = new Map<string, Session<never, unknown>>();

	constructor(private readonly maxFrameBytes: number) {}

	/** Takes ownership only after an uncancelled open and successful read of its row. */
	async attach(
		id: number,
		pending: Promise<Session<never, unknown>>,
		signal: AbortSignal,
	): Promise<SessionAttachment> {
		const session = await untilAborted(pending, signal);
		try {
			const info = await untilAborted(session.info(), signal);
			signal.throwIfAborted();
			const attachment = crypto.randomUUID();
			const value = { info, attachment };
			if (jsonBytes({ id, value }) > this.maxFrameBytes)
				throw new RemoteError(
					"too-large",
					"The attachment's Session info does not fit in one frame.",
				);
			this.#open.set(attachment, session);
			this.#lifetimes.attach(session.id);
			return value;
		} catch (error) {
			await session.close();
			throw error;
		}
	}

	signal(id: string): AbortSignal | undefined {
		return this.#lifetimes.signal(id);
	}

	find(id: string, token: string): Session<Json, unknown> {
		const session = this.#open.get(token);
		if (session?.id !== id)
			throw new RemoteError("not-found", "No such attachment on this connection.");
		return session as Session<Json, unknown>;
	}

	/** Consume before awaiting. A retry cannot close another attachment, even to the same Session. */
	close(id: string, token: string, options?: CloseOptions): Promise<void> {
		const session = this.find(id, token);
		this.#open.delete(token);
		this.#lifetimes.detach(id);
		return session.close(options);
	}

	/** A disconnect only detaches. Each pending explicit open also sees the end of its request. */
	async detach(): Promise<void> {
		const sessions = [...this.#open.values()];
		this.#open.clear();
		for (const session of sessions) this.#lifetimes.detach(session.id);
		await Promise.all(sessions.map((session) => session.close()));
	}
}
