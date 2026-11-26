/**
 * Closed canonical activity kinds: what a tool call does, as a tool's `facts` and a Session's
 * readers name it. Classifiers emit only these; wire readers keep a fact's kind open for newer
 * minors. Additive only.
 */
export const TOOL_ACTIVITY_KINDS = [
	"read",
	"list",
	"search",
	"write",
	"edit",
	"delete",
	"move",
	"execute",
	"fetch",
	"delegate",
	"other",
] as const;

export type ToolActivityKind = (typeof TOOL_ACTIVITY_KINDS)[number];
