import type { ProtocolMessage, SessionEntry } from "@repo/protocol";
import type { SessionViewState } from "./contracts";

type PendingEntry = Extract<SessionEntry, { kind: "pending_input" }> & {
	readonly message: ProtocolMessage;
};

/** The prompts that open a fresh turn, from submission until the turn delivers them. */
export interface OpeningTurnInputs {
	/** The turn still awaits admission, so its prompts are queued rather than starting. */
	readonly queued: boolean;
	/**
	 * Every linked input still pending, including one whose durable entry has not loaded yet: none
	 * of them is a follow-up. Older identity-only entries are left out, as they cannot be shown.
	 */
	readonly ids: ReadonlySet<string>;
	/** The full durable prompts among them, in transcript order. */
	readonly entries: readonly PendingEntry[];
}

const NONE: OpeningTurnInputs = { queued: false, ids: new Set(), entries: [] };

/**
 * Explicit input that opens a fresh turn: linked by the turn's lifecycle while it is queued and,
 * once admitted, while it runs until the input is delivered. A resuming turn's input and input sent
 * while a turn runs stay pending follow-ups. Linkage, not preview text or Session busy status,
 * distinguishes the two.
 */
export function openingTurnInputs(state: SessionViewState): OpeningTurnInputs {
	const lifecycle = state.liveState.turnLifecycle;
	if (lifecycle === undefined || lifecycle.resumed === true) return NONE;
	if (lifecycle.state !== "queued" && lifecycle.state !== "running") return NONE;
	const linked = lifecycle.inputs?.pendingEntryIds;
	if (linked === undefined || linked.length === 0) return NONE;

	const pending = new Set(state.liveState.pendingInputs.map((input) => input.id));
	const ids = new Set(linked.filter((id) => pending.has(id)));
	const entries: PendingEntry[] = [];
	for (const { entry } of state.transcript) {
		if (entry.kind !== "pending_input" || !ids.has(entry.id)) continue;
		if (entry.message === undefined) ids.delete(entry.id);
		else entries.push({ ...entry, message: entry.message });
	}
	return { queued: lifecycle.state === "queued", ids, entries };
}
