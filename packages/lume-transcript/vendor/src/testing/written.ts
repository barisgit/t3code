import type { SessionEvent } from "@repo/session-model";
import { PersistentList } from "../list";
import type { LinkedRunView, TranscriptView, TurnPart, TurnState, TurnView } from "../view-types";

// How a case is written: its view's turns and parts as arrays, and a turn by the fields every case
// shares.

export interface TranscriptCase {
	readonly name: string;
	/** The commits whose defects it guards, when it has some. */
	readonly guards?: readonly string[];
	readonly events: readonly SessionEvent[];
	/** The view after every event, but its live `status`. */
	readonly expected: Omit<TranscriptView, "status">;
	/** The state of each turn after the first `after` events, as a live reader shows it. */
	readonly checkpoints?: readonly {
		readonly after: number;
		readonly states: readonly TurnState[];
	}[];
}
/** A case with its turns written as an array. */
export type WrittenCase = Omit<TranscriptCase, "expected"> & {
	readonly expected: Omit<TranscriptCase["expected"], "turns"> & {
		readonly turns: readonly TurnView[];
	};
};

/** A view with its parts written as an array. */
export type Written<T extends { readonly parts: unknown }> = Omit<T, "parts"> & {
	readonly parts?: readonly TurnPart[];
};

/**
 * A turn of `item` sent by the fixture's default sender, with the fields every case shares; the
 * fixture admits each item at the seq it is named by.
 */
export function turn(
	item: string,
	input: string,
	rest: Partial<Omit<Written<TurnView>, "linked">> & {
		readonly linked?: readonly Written<LinkedRunView>[];
	} = {},
): TurnView {
	const { parts, linked, ...fields } = rest;
	return {
		item,
		position: Number(item),
		key: `k${item}`,
		from: "caller",
		kind: "input",
		...(rest.kind === "compact" ? {} : { delivery: "queue" as const }),
		input,
		state: "done",
		...fields,
		parts: PersistentList.from(parts ?? []),
		linked: PersistentList.from(
			(linked ?? []).map((run) => ({ ...run, parts: PersistentList.from(run.parts ?? []) })),
		),
	};
}
