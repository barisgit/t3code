// Readers of v3 turn records. A turn is a `turn_started`/`turn_ended` pair; its replies, results,
// attempts, mid-turn inputs and in-turn compactions link forward to it by `turnId`. Totals are
// derived from those members, never stored, so they cannot drift from the steps they summarize.
// Legacy end-only `turn` entries keep their stored totals; these helpers never read them.
import type { ProtocolUsage, SessionEntry } from "./session";

/** Usage and cost a turn spent, derived from its billed members. */
export interface TurnTotals {
	readonly usage: ProtocolUsage;
	/** Sum of the known costs. */
	readonly costUsd: number;
	/** False when any counted member has unknown cost (null or absent). */
	readonly costComplete: boolean;
}

/** Totals of a turn with no billed member yet. */
export const EMPTY_TURN_TOTALS: TurnTotals = {
	usage: {
		input: null,
		output: null,
		reasoning: null,
		cacheRead: null,
		cacheWrite: null,
		total: null,
	},
	costUsd: 0,
	costComplete: true,
};

/**
 * The billed contribution of one entry to its turn, or undefined when the entry bills nothing:
 * replies and attempts (each one model call), and automatic or overflow compactions (their summary
 * call). Results, inputs and manual compactions carry no turn spend.
 */
export function memberTotals(entry: SessionEntry): TurnTotals | undefined {
	if (entry.kind === "reply" || entry.kind === "attempt") return billed(entry.usage, entry.costUsd);
	if (entry.kind === "compaction" && entry.reason !== "manual") {
		return billed(entry.usage, entry.costUsd);
	}
	return undefined;
}

/** Adds two totals; usage fields stay null until some member reports them. */
export function addTurnTotals(a: TurnTotals, b: TurnTotals): TurnTotals {
	return {
		usage: {
			input: addNullable(a.usage.input, b.usage.input),
			output: addNullable(a.usage.output, b.usage.output),
			reasoning: addNullable(a.usage.reasoning, b.usage.reasoning),
			cacheRead: addNullable(a.usage.cacheRead, b.usage.cacheRead),
			cacheWrite: addNullable(a.usage.cacheWrite, b.usage.cacheWrite),
			total: addNullable(a.usage.total, b.usage.total),
		},
		costUsd: a.costUsd + b.costUsd,
		costComplete: a.costComplete && b.costComplete,
	};
}

/** Every turn's derived totals, by `turnId`; each member counts once, in any physical order. */
export function turnTotalsById(entries: Iterable<SessionEntry>): ReadonlyMap<string, TurnTotals> {
	const totals = new Map<string, TurnTotals>();
	for (const entry of entries) {
		const turnId = "turnId" in entry ? entry.turnId : undefined;
		const member = turnId === undefined ? undefined : memberTotals(entry);
		if (turnId === undefined || member === undefined) continue;
		totals.set(turnId, addTurnTotals(totals.get(turnId) ?? EMPTY_TURN_TOTALS, member));
	}
	return totals;
}

/** True for an entry that closes the turn its `turnId` names, of any record generation. */
export function isTurnEnd(entry: SessionEntry): entry is Extract<
	SessionEntry,
	{ kind: "turn_ended" | "turn_finished" | "turn" }
> & {
	readonly turnId: string;
} {
	return (
		(entry.kind === "turn_ended" || entry.kind === "turn_finished" || entry.kind === "turn") &&
		entry.turnId !== undefined
	);
}

/**
 * Turns started and never ended, in start order: running, crashed, or inherited by a branch.
 * Resolved by `turnId`, never by position, so an open turn need not be the latest entries.
 */
export function unfinishedTurnIds(entries: Iterable<SessionEntry>): readonly string[] {
	const open = new Set<string>();
	for (const entry of entries) {
		if (entry.kind === "turn_started") open.add(entry.turnId);
		else if (isTurnEnd(entry)) open.delete(entry.turnId);
	}
	return [...open];
}

function billed(usage: ProtocolUsage, costUsd: number | null | undefined): TurnTotals {
	return { usage, costUsd: costUsd ?? 0, costComplete: costUsd !== undefined && costUsd !== null };
}

function addNullable(a: number | null, b: number | null): number | null {
	if (a === null) return b;
	if (b === null) return a;
	return a + b;
}
