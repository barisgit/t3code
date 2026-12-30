// When a compaction is due before a model invocation: a pure rule over the facts a Session gives
// its compaction. The Session holds no rule of its own; a compaction uses this one or another. A
// turn has no upper bound on its steps, so nothing here ends compaction for the rest of a turn: a
// wait ends once the request has grown.

/**
 * A compaction is due once the request leaves less room in the model's window than `reserveTokens`
 * or the output limit the call asks for, whichever is larger, or exceeds `triggerTokens`.
 */
export interface CompactionTrigger {
	/** `false`: never due. A request to compact and an overflow do not ask. */
	readonly enabled: boolean;
	/** Tokens left free below the model's context window, at least. */
	readonly reserveTokens: number;
	/** Also due once the request exceeds this, below the window rule. */
	readonly triggerTokens?: number | undefined;
}

export const DEFAULT_COMPACTION_TRIGGER: CompactionTrigger = Object.freeze({
	enabled: true,
	reserveTokens: 16_384,
});

/** The size of a request and the room its model has for it. */
interface RequestBudget {
	/** The model's context window; 0 when unknown. */
	readonly contextTokens: number;
	readonly usedTokens: number;
	/** The output limit the call asks for. */
	readonly reservedOutput: number;
}

/** How the running turn's last compaction ended. */
export interface PreviousCompaction {
	readonly outcome: "compacted" | "nothing" | "failed";
	/** The failures in a row, this one included; 0 after one that replaced messages. */
	readonly failures: number;
	/** The request it left. */
	readonly budget: RequestBudget;
}

/** What a Session tells its compaction before each model invocation. */
export interface CompactionFacts {
	/** The `<provider>/<model>` the request goes to, without a thinking level. */
	readonly model: string;
	readonly budget: RequestBudget;
	readonly previous?: PreviousCompaction | undefined;
	/** The model of the last request a model answered, and when that ended, in epoch milliseconds. */
	readonly lastRequest?: { readonly model: string; readonly at: number } | undefined;
}

/** The growth waited for where the model's window is unknown. */
const UNKNOWN_WINDOW_GROWTH = 8_000;

function fires(trigger: CompactionTrigger, budget: RequestBudget): boolean {
	if (!trigger.enabled) return false;
	const { contextTokens, usedTokens, reservedOutput } = budget;
	const reserve = Math.max(trigger.reserveTokens, reservedOutput);
	const window = contextTokens > 0 && usedTokens > contextTokens - reserve;
	return window || (trigger.triggerTokens !== undefined && usedTokens > trigger.triggerTokens);
}

/**
 * Whether a compaction is due. One that left the request below the trigger delays nothing: the next
 * is due when the trigger fires again. After one that left it past the trigger, the next waits until
 * the request has grown by a sixteenth of the window, so it is not compacted at every step. Each
 * failure in a row doubles that growth, so a summary that never works is paid for a few times and
 * not at every step, and it is at most half the room left in the window, so another try always
 * comes before the window is full.
 */
export function compactionDue(
	trigger: CompactionTrigger,
	{ budget, previous }: Pick<CompactionFacts, "budget" | "previous">,
): boolean {
	if (!fires(trigger, budget)) return false;
	if (previous === undefined || !fires(trigger, previous.budget)) return true;

	const { contextTokens, usedTokens } = previous.budget;
	const growth = contextTokens > 0 ? contextTokens / 16 : UNKNOWN_WINDOW_GROWTH;
	const wait = growth * 2 ** Math.max(0, previous.failures - 1);
	const room = contextTokens - usedTokens;
	return budget.usedTokens >= usedTokens + (room > 0 ? Math.min(wait, room / 2) : wait);
}
