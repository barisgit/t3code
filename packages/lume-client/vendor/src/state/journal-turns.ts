import {
	EMPTY_TURN_TOTALS,
	type SessionEntry,
	type TurnTotals,
	turnTotalsById,
} from "@repo/protocol";
import type { Transcript } from "./transcript";

type Entry<K extends SessionEntry["kind"]> = Extract<SessionEntry, { kind: K }>;

/** A closed turn over retained pages; legacy terminals retain their original stored totals. */
export interface JournalTurn {
	readonly end: Entry<"turn_ended" | "turn_finished" | "turn">;
	readonly start?: Entry<"turn_started">;
	readonly members: readonly SessionEntry[];
	readonly inputs: readonly SessionEntry[];
	/** Derived from retained members for v3 turns; paging older members refreshes the totals. */
	readonly totals: TurnTotals;
}

const turnsByTranscript = new WeakMap<Transcript, readonly JournalTurn[]>();

/**
 * Joins turn identities across physical pages without fabricating durable entries. Opening inputs
 * come from the start's list; immutable pre-existing inputs admitted later join through receipts.
 * A linked message without a retained start is not admitted as a turn input.
 */
export function journalTurns(transcript: Transcript): readonly JournalTurn[] {
	const cached = turnsByTranscript.get(transcript);
	if (cached !== undefined) return cached;
	const entries = transcript.slice().map(({ entry }) => entry);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const starts = new Map<string, Entry<"turn_started">>();
	const members = new Map<string, SessionEntry[]>();
	for (const entry of entries) {
		if (entry.kind === "turn_started") starts.set(entry.turnId, entry);
		if (!("turnId" in entry) || entry.turnId === undefined) continue;
		const group = members.get(entry.turnId) ?? [];
		group.push(entry);
		members.set(entry.turnId, group);
	}
	const totals = turnTotalsById(entries);
	const turns = entries.flatMap((end): JournalTurn[] => {
		if (end.kind !== "turn_ended" && end.kind !== "turn_finished" && end.kind !== "turn") return [];
		const start = end.turnId === undefined ? undefined : starts.get(end.turnId);
		const group = end.turnId === undefined ? [] : (members.get(end.turnId) ?? []);

		return [
			{
				end,
				...(start === undefined ? {} : { start }),
				members: group,
				inputs: turnInputs(start, end, group).flatMap((id) => byId.get(id) ?? []),
				totals:
					end.kind === "turn"
						? { usage: end.usage, costUsd: end.costUsd, costComplete: end.costComplete ?? false }
						: (totals.get(end.turnId) ?? EMPTY_TURN_TOTALS),
			},
		];
	});
	turnsByTranscript.set(transcript, turns);
	return turns;
}

/** Opening lists and receipts refer to immutable entries that may precede their consuming turn. */
function turnInputs(
	start: Entry<"turn_started"> | undefined,
	end: JournalTurn["end"],
	members: readonly SessionEntry[],
): string[] {
	const inputs = new Set(
		start?.inputEntryIds ?? (end.kind === "turn" ? end.inputEntryIds : []) ?? [],
	);
	for (const entry of members) {
		if (entry.kind === "turn_input") inputs.add(entry.inputEntryId);
		else if (entry.kind === "message" && start !== undefined) inputs.add(entry.id);
	}
	return [...inputs];
}
