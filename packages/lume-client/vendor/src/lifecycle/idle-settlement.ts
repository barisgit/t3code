import type { ObservedSessionEvent, SessionEventEnvelope } from "@repo/protocol";
import { type AssetSendPort, sendComposed } from "./asset-send";
import type {
	SessionAssetSendResult,
	SessionIdleSettlement,
	SessionSendAndWaitInput,
	SessionSendAndWaitOptions,
	SessionSendAndWaitResult,
} from "./contracts";

/**
 * The caller's side of one registered settlement. Activate it immediately before dispatch so the
 * count starts with the send's own events; cancel it when the send fails or is not accepted.
 */
export interface IdleSettlementHandle {
	readonly settled: Promise<SessionIdleSettlement>;
	activate(): void;
	cancel(message: string): void;
}

/**
 * Owns an attachment's single idle settlement: registration, activation, the event count, the
 * last turn end, and resolution at idle or rejection. Only one may be active: Session idle does not
 * say whose input it ended.
 */
export class IdleSettlement {
	#observer: IdleSettlementObserver | undefined;

	/**
	 * Register before dispatch, so an `idle` that arrives before the send response still settles.
	 * Throws while another settlement is registered.
	 */
	register(onEvent?: (envelope: SessionEventEnvelope) => void): IdleSettlementHandle {
		if (this.#observer !== undefined) throw new Error("settlement operation is already active");

		const settled = Promise.withResolvers<SessionIdleSettlement>();
		// Detach can reject the settlement before dispatch finishes. Observe the rejection now so the
		// caller, still awaiting the send response, never sees an unhandled rejection.
		settled.promise.catch(() => undefined);
		const observer: IdleSettlementObserver = {
			active: false,
			eventCount: 0,
			...(onEvent === undefined ? {} : { onEvent }),
			resolve: settled.resolve,
			reject: settled.reject,
		};
		this.#observer = observer;

		return {
			settled: settled.promise,
			activate: () => {
				observer.active = true;
			},
			cancel: (message) => {
				if (this.#observer !== observer) return;
				this.#observer = undefined;
				observer.reject(new Error(message));
			},
		};
	}

	/**
	 * Registers, sends through `port`, and resolves once the accepted burst reaches idle. A send
	 * that fails or is not accepted settles nothing: its failure is thrown or returned as data.
	 */
	async sendAndWait(
		port: AssetSendPort,
		input: SessionSendAndWaitInput,
		options: SessionSendAndWaitOptions,
	): Promise<SessionSendAndWaitResult> {
		const settlement = this.register(options.onEvent);

		let sent: SessionAssetSendResult;
		try {
			// Activation waits for asset staging, so the count starts with this send's own events.
			sent = await sendComposed(port, input, () => settlement.activate());
		} catch (error) {
			settlement.cancel("send failed before idle settlement");
			throw error;
		}

		if (!sent.ok) {
			settlement.cancel("send was not accepted for idle settlement");
			return sent;
		}

		return { ...sent, settlement: await settlement.settled };
	}

	/** Count one applied event toward the active settlement; `idle` resolves it. */
	observe(envelope: SessionEventEnvelope): void {
		const observer = this.#observer;
		if (observer === undefined || !observer.active) return;
		observer.eventCount += 1;
		if (envelope.event.type === "turn_end") observer.turnEnd = envelope.event;
		// Like `turnEnd`, the reason is the latest turn's: a turn that starts afterwards drops it.
		if (envelope.event.type === "turn_start") delete observer.failureDetail;
		if (envelope.event.type === "turn_failure_detail") {
			observer.failureDetail = envelope.event.detail;
		}

		try {
			observer.onEvent?.(envelope);
		} catch {
			// Observational callbacks never disrupt ordered event application.
		}

		if (envelope.event.type !== "idle") return;
		this.#observer = undefined;
		observer.resolve({
			eventCount: observer.eventCount,
			...(observer.turnEnd === undefined ? {} : { turnEnd: observer.turnEnd }),
			...(observer.failureDetail === undefined ? {} : { failureDetail: observer.failureDetail }),
		});
	}

	/** Reject whichever settlement is registered, active or not; the attachment can no longer settle it. */
	reject(message: string): void {
		const observer = this.#observer;
		if (observer === undefined) return;
		this.#observer = undefined;
		observer.reject(new Error(message));
	}
}

interface IdleSettlementObserver {
	active: boolean;
	eventCount: number;
	turnEnd?: Extract<ObservedSessionEvent, { type: "turn_end" }>;
	failureDetail?: string;
	readonly onEvent?: (envelope: SessionEventEnvelope) => void;
	readonly resolve: (settlement: SessionIdleSettlement) => void;
	readonly reject: (error: Error) => void;
}
