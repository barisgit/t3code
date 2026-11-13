/** A change to the set of tools the model is offered, as the Session log records it. */
export interface ToolOfferEntry {
	readonly kind: "tool_offer";
	readonly version: number;
	/** Tools newly offered or whose offered declaration changed; names only, the declarations stay in the log. */
	readonly added: readonly string[];
	/** Tools no longer offered. */
	readonly removed: readonly string[];
}
