import type { OperationMap } from "@repo/protocol";
import { ProtocolRequestError } from "../connection/connection";
import type { SessionAttachment } from "../lifecycle/attachment";
import type { Client } from "../lifecycle/client";
import { isTransientReattachFailure } from "../lifecycle/reattach";
import { PairingRequiredError } from "./connection";

/** Connection facts only; catalog and Session facts remain owned by their SDK objects. */
export interface BrowserSessionState {
	readonly status: "connecting" | "live" | "recovering" | "detached" | "pairing";
	readonly client?: Client;
	readonly attachment?: SessionAttachment;
	readonly error?: string;
}

/**
 * Owns browser network recovery and the selected attachment. Connection creation is injected;
 * consumers call wake on online/visibility changes and close at teardown. Never replays requests.
 */
export class BrowserSession {
	readonly #connect: () => Promise<Client>;
	readonly #listeners = new Set<() => void>();
	#state: BrowserSessionState = { status: "detached" };
	#selected: string | undefined;
	#selection = 0;
	#closed = false;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#attempt: Promise<void> | undefined;
	#retry = 0;
	#lost = false;
	#stopAttachment: (() => void) | undefined;
	#stopLoss: (() => void) | undefined;

	constructor(
		connect: () => Promise<Client>,
		private readonly attachInput: Omit<OperationMap["session.attach"]["input"], "sessionId"> = {
			renderers: [],
		},
	) {
		this.#connect = connect;
	}

	get state(): BrowserSessionState {
		return this.#state;
	}

	/** Snapshot identity changes only when a connection/attachment fact changes. */
	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	/** Starts or immediately retries a disconnected client; coalesces wake events during attempts. */
	wake = (): void => {
		if (this.#closed || (this.#state.status === "live" && !this.#lost)) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (this.#attempt !== undefined) return;
		this.#attempt = this.#restore().finally(() => {
			this.#attempt = undefined;
		});
	};

	/** Switches leases, not Session truth. A slower previous attach can never replace a newer one. */
	async select(sessionId: string | undefined): Promise<void> {
		this.#selected = sessionId;
		const selection = ++this.#selection;
		const client = this.#state.client;
		this.#stopAttachment?.();
		this.#stopAttachment = undefined;
		const previous = this.#state.attachment;
		const { attachment: _retired, ...unattached } = this.#state;
		this.#publish(unattached);
		if (previous !== undefined) await previous.detach();
		if (client === undefined || sessionId === undefined || this.#lost) return;

		let attachment: SessionAttachment;
		try {
			attachment = await client.attach(sessionId, {
				...this.attachInput,
				// Passive viewers must not claim they can answer a pending interaction.
				...(client.hello.scopes?.includes("operate") === false
					? {
							capabilities: (this.attachInput.capabilities ?? []).filter(
								(capability) => capability !== "ui.dialogs",
							),
						}
					: {}),
			});
		} catch (error) {
			if (this.#closed || selection !== this.#selection || client !== this.#state.client) return;
			this.#failed(error);
			throw error;
		}
		if (this.#closed || selection !== this.#selection || client !== this.#state.client) {
			await attachment.detach();
			return;
		}
		this.#stopAttachment = attachment.onChange((state) => {
			if (state.status === "detached" && !this.#closed) this.#connectionLost();
		});
		this.#publish({ status: "live", client, attachment });
		if (attachment.state.status === "detached") this.#connectionLost();
	}

	/** Cancels retries and closes only connections/leases this owner constructed. */
	async close(): Promise<void> {
		this.#closed = true;
		++this.#selection;
		clearTimeout(this.#timer);
		this.#stopAttachment?.();
		this.#stopLoss?.();
		await this.#attempt;
		await this.#state.client?.close();
		this.#listeners.clear();
	}

	async #restore(): Promise<void> {
		const previous = this.#state.client;
		this.#stopAttachment?.();
		this.#stopLoss?.();
		++this.#selection;
		this.#publish({ status: previous === undefined ? "connecting" : "recovering" });
		try {
			await previous?.close();
			const client = await this.#connect();
			if (this.#closed) {
				await client.close();
				return;
			}
			if (client.launched?.type === "refused") {
				await client.close();
				throw new Error(client.launched.message);
			}
			this.#lost = false;
			this.#publish({ status: "live", client });
			this.#stopLoss = client.onConnectionLost(() => this.#connectionLost());
			await this.select(this.#selected);
			this.#retry = 0;
		} catch (error) {
			if (this.#closed) return;
			this.#failed(error);
		}
	}

	#failed(error: unknown): void {
		// A refused selection says nothing about the transport: another bookmark can still attach.
		const refused = error instanceof ProtocolRequestError && !isTransientReattachFailure(error);
		this.#lost = !refused || this.#state.client === undefined;
		this.#publish({
			...this.#state,
			status: error instanceof PairingRequiredError ? "pairing" : "detached",
			error: error instanceof Error ? error.message : String(error),
		});
		if (
			!(error instanceof PairingRequiredError) &&
			(!(error instanceof ProtocolRequestError) || isTransientReattachFailure(error))
		)
			this.#schedule();
	}

	#connectionLost(): void {
		this.#lost = true;
		this.#publish({ ...this.#state, status: "detached" });
		this.#schedule();
	}

	#schedule(): void {
		if (this.#closed || this.#timer !== undefined) return;
		const delay = Math.min(1_000 * 2 ** Math.min(this.#retry++, 9), 300_000);
		this.#timer = setTimeout(this.wake, delay);
	}

	#publish(state: BrowserSessionState): void {
		this.#state = state;
		for (const listener of this.#listeners) listener();
	}
}
