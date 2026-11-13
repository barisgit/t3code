/** The host AI operation an extension's model call ran. */
export type ModelCallOperation =
	| "generate"
	| "decide"
	| "image"
	| "search"
	| "embed"
	| "rerank"
	| "agent";

/** How an extension's model call ended. */
export type ModelCallOutcome = "completed" | "failed" | "aborted";
