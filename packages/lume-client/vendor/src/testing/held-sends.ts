import type {
	OperationMap,
	PendingInputSnapshot,
	ProtocolError,
	ReturnedInput,
	SessionEventEnvelope,
	SkillReference,
} from "@repo/protocol";

/**
 * How a held send ended: appended, or left undelivered from `sequence` in the submission order,
 * `failed` when a failing turn discarded it, which its failure reports beside the place.
 */
export type HeldOutcome =
	| { readonly delivered: true }
	| { readonly sequence: number; readonly failed?: ProtocolError };

interface Held {
	readonly sessionId: string;
	readonly input: PendingInputSnapshot;
	/** Its place in the Session's submission order, which its failure and its return name. */
	readonly sequence: number;
	/** The skill the input invokes, handed back with its text. */
	readonly skillReference: SkillReference | undefined;
	/** Absent for input a resume recovered: no sender awaits it. */
	readonly settle: ((outcome: HeldOutcome) => void) | undefined;
}

/** What discarding a Session's held input took: how much, and the recovered text to hand back. */
export interface DiscardedInputs {
	readonly withdrawn: number;
	readonly returned: readonly ReturnedInput[];
}

/** What a recovered input carries beside its text: a fixed pending id, and the skill it invokes. */
export interface RecoveredInputOptions {
	readonly id?: string;
	readonly skillReference?: SkillReference;
}

type Emit = (sessionId: string, event: SessionEventEnvelope["event"]) => void;

/**
 * The pending input a fake App holds until the test delivers or discards it, oldest first, as a
 * busy Session's queue would. Each held send's promise resolves directly with what its `settle`
 * callback returns, so a caller that returns the promise as its response settles the client's
 * request in the same microtask an App's reply would. Every change of a Session's list is
 * published through `emit` as `pending_inputs_changed`.
 */
export class HeldSends {
	readonly #held: Held[] = [];
	readonly #emit: Emit;
	#nextId = 0;

	constructor(emit: Emit) {
		this.#emit = emit;
	}

	get count(): number {
		return this.#held.length;
	}

	/** A Session's held input as its live state lists it, in submission order. */
	list(sessionId: string): PendingInputSnapshot[] {
		return this.#held.filter((held) => held.sessionId === sessionId).map((held) => held.input);
	}

	/** Holds one send of `sessionId`; it settles to `settle(outcome)` when the test decides. */
	hold<TSettled>(
		sessionId: string,
		input: Omit<PendingInputSnapshot, "id">,
		settle: (outcome: HeldOutcome) => TSettled,
	): Promise<TSettled> {
		return new Promise((resolve) => {
			this.#push(sessionId, input, undefined, (outcome) => resolve(settle(outcome)));
		});
	}

	/** Holds input a resume recovered, which no sender awaits. */
	recover(sessionId: string, preview: string, options: RecoveredInputOptions = {}): void {
		const { id, skillReference } = options;
		this.#push(
			sessionId,
			{ delivery: "queue", preview, ...(id === undefined ? {} : { id }) },
			skillReference,
			undefined,
		);
	}

	/** A Session's held steers missed their turn: they become follow-ups. */
	promote(sessionId: string): void {
		for (const [index, held] of this.#held.entries()) {
			if (held.sessionId !== sessionId || held.input.delivery !== "steer") continue;
			this.#held[index] = { ...held, input: { ...held.input, delivery: "queue" } };
		}
		this.#changed(sessionId);
	}

	/** Delivers or discards the oldest held input; false when none is held. */
	settleOldest(delivered: boolean): boolean {
		const held = this.#held.shift();
		if (held === undefined) return false;

		held.settle?.(delivered ? { delivered } : { sequence: held.sequence });
		this.#changed(held.sessionId);
		return true;
	}

	/** Discards a Session's held input as an abort does, publishing it as `queue_cleared`. */
	abort(sessionId: string): void {
		const { withdrawn: dropped, returned } = this.discardSession(sessionId);
		if (dropped === 0) return;
		this.#emit(sessionId, {
			type: "queue_cleared",
			dropped,
			...(returned.length > 0 ? { returned } : {}),
		});
	}

	/**
	 * A failing turn discards a Session's held input: senders fail with `failed` beside their place
	 * in the submission order, and the Session announces the host's text it hands back.
	 */
	fail(sessionId: string, failed: ProtocolError): void {
		const { withdrawn: dropped, returned } = this.discardSession(sessionId, failed);
		if (returned.length > 0) this.#emit(sessionId, { type: "queue_cleared", dropped, returned });
	}

	/**
	 * Discards every held input of one Session; senders fail `not_delivered`, or with `failed` when
	 * a failing turn discarded them, and recovered text is returned.
	 */
	discardSession(sessionId: string, failed?: ProtocolError): DiscardedInputs {
		const discarded = this.#held.filter((held) => held.sessionId === sessionId);
		if (discarded.length === 0) return { withdrawn: 0, returned: [] };

		this.#held.splice(
			0,
			this.#held.length,
			...this.#held.filter((held) => held.sessionId !== sessionId),
		);
		for (const held of discarded)
			held.settle?.({ sequence: held.sequence, ...(failed === undefined ? {} : { failed }) });
		this.#changed(sessionId);
		return {
			withdrawn: discarded.length,
			returned: discarded
				.filter((held) => held.settle === undefined)
				.map((held) => ({
					text: held.input.preview,
					sequence: held.sequence,
					...(held.skillReference === undefined ? {} : { skillReference: held.skillReference }),
				})),
		};
	}

	#push(
		sessionId: string,
		input: Omit<PendingInputSnapshot, "id"> & { readonly id?: string },
		skillReference: SkillReference | undefined,
		settle: Held["settle"],
	): void {
		const sequence = ++this.#nextId;
		this.#held.push({
			sessionId,
			input: { id: `pending-${sequence}`, ...input },
			sequence,
			skillReference,
			settle,
		});
		this.#changed(sessionId);
	}

	#changed(sessionId: string): void {
		this.#emit(sessionId, { type: "pending_inputs_changed", inputs: this.list(sessionId) });
	}
}

/** How a held send is listed: its delivery, `queue` when unset, and its text. */
export function heldInput(
	input: OperationMap["session.send"]["input"],
): Omit<PendingInputSnapshot, "id"> {
	const { content } = input.message;
	const preview =
		typeof content === "string"
			? content
			: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	return { delivery: input.delivery ?? "queue", preview };
}
