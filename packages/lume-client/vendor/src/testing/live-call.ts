import type { ProtocolValue, SessionEvent, ToolActivityFact, ToolOccurrence } from "@repo/protocol";

type EventOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;

/** Provider identity of one call; `parent` and `parentOccurrence` are set together on nested calls. */
export interface LiveCallSpec {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly responseId: string;
	readonly parent?: string;
	readonly parentOccurrence?: ToolOccurrence;
	readonly stepIndex?: number;
}

/**
 * Publishes one foreground call with the producer's ownership grammar: provisional input events
 * carry `responseId`; after its durable start is committed, `admitted` assigns the exact
 * `toolStartedEntryId`, which every later event carries. History alone never makes a call
 * running, so a fixture showing live execution commits the durable entry between `inputEnd` and
 * `admitted`, then continues through this class. Revisions increase per call, as in the runtime.
 */
export class LiveCall {
	#revision = 0;
	#anchor: string | undefined;

	constructor(private readonly spec: LiveCallSpec) {}

	get toolCallId(): string {
		return this.spec.toolCallId;
	}

	/** The exact executing-parent identity a nested call's durable start and events carry. */
	get occurrence(): ToolOccurrence {
		if (this.#anchor === undefined) throw new Error(`${this.spec.toolCallId} is not admitted`);
		return { toolStartedEntryId: this.#anchor, toolCallId: this.spec.toolCallId };
	}

	inputStart(): SessionEvent {
		return { type: "tool_input_start", ...this.#identity() };
	}

	inputUpdate(input: ProtocolValue, activity?: readonly ToolActivityFact[]): SessionEvent {
		const rawSnapshot = JSON.stringify(input.type === "json" ? input.value : input);
		return {
			type: "tool_input_update",
			...this.#identity(),
			rawSnapshot,
			parsedSnapshot: input,
			bounds: { truncated: false },
			...(activity === undefined ? {} : { activity }),
		};
	}

	inputEnd(input: ProtocolValue, activity?: readonly ToolActivityFact[]): SessionEvent {
		return {
			type: "tool_input_end",
			...this.#identity(),
			terminal: "complete",
			input,
			...(activity === undefined ? {} : { activity }),
		};
	}

	/** Admission follows the durable start `anchor`'s commit and precedes dispatch. */
	admitted(
		anchor: string,
		input: ProtocolValue,
		activity?: readonly ToolActivityFact[],
	): SessionEvent {
		this.#anchor = anchor;
		return {
			type: "tool_admitted",
			...this.#identity(),
			toolStartedEntryId: anchor,
			input,
			...(activity === undefined ? {} : { activity }),
		};
	}

	start(input: ProtocolValue, activity?: readonly ToolActivityFact[]): SessionEvent {
		return {
			type: "tool_start",
			...this.#identity(),
			input,
			...(activity === undefined ? {} : { activity }),
		};
	}

	update(input: ProtocolValue, partial: ProtocolValue): SessionEvent {
		return {
			type: "tool_update",
			...this.#identity(),
			input,
			partial,
			bounds: { truncated: false },
		};
	}

	end(outcome: EventOf<"tool_end">["outcome"], result?: ProtocolValue): SessionEvent {
		return {
			type: "tool_end",
			...this.#identity(),
			outcome,
			...(result === undefined ? {} : { result }),
		};
	}

	/** Ownership ends without an outcome; the call stays visible as unknown history. */
	retired(): SessionEvent {
		return { type: "tool_retired", ...this.#identity() };
	}

	#identity() {
		const { toolCallId, toolName, responseId, parent, parentOccurrence, stepIndex } = this.spec;
		return {
			toolCallId,
			toolId: `builtin:${toolName}`,
			toolName,
			responseId,
			stepIndex: stepIndex ?? 0,
			revision: ++this.#revision,
			...(this.#anchor === undefined ? {} : { toolStartedEntryId: this.#anchor }),
			...(parent === undefined ? {} : { parent }),
			...(parentOccurrence === undefined ? {} : { parentOccurrence }),
		};
	}
}
