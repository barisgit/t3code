/**
 * Closed canonical activity kinds. Agent-core classifiers emit only these;
 * wire readers keep `ToolActivityFact.kind` open for newer minors.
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

/**
 * Whether declared `kinds` are `read` alone: the tool loads content and writes or runs nothing.
 * Select "the tool that reads" with this, never by name; `bash` also declares `read`, so
 * containing it does not qualify.
 */
export function declaresOnlyReads(kinds: readonly ToolActivityKind[] | undefined): boolean {
	return kinds !== undefined && kinds.length > 0 && kinds.every((kind) => kind === "read");
}

/**
 * Named hues that tell items apart (one role from another); the same names as UIR's `color`.
 * A colour carries no meaning of its own and always decorates text that already names the thing.
 * Clients map each name to their own palette.
 */
export const TEXT_COLORS = [
	"red",
	"orange",
	"yellow",
	"green",
	"cyan",
	"sky",
	"blue",
	"purple",
	"magenta",
] as const;

export type TextColor = (typeof TEXT_COLORS)[number];

/** A piece of a label; `color` is a name from `TEXT_COLORS`. */
export interface TextSpan {
	readonly text: string;
	readonly color?: TextColor;
}

/** `kind` remains open so newer minors do not break older clients. */
export interface ToolActivityFact {
	readonly kind: ToolActivityKind | (string & {});
	readonly locations?: readonly string[];
	readonly query?: string;
	readonly label?: string;
	/**
	 * `label` in pieces, some coloured (`[{ text: "fixer", color: "green" }, { text: " · fix it" }]`).
	 * The texts concatenate to `label` exactly; a client that does not draw spans shows `label`.
	 */
	readonly labelSpans?: readonly TextSpan[];
	/**
	 * Only on a `delegate` fact, for a call to an agent that already exists: `steer` messages it
	 * while it runs, so the call's result only confirms delivery and the agent's answer arrives
	 * with the call that runs it; `continue` gives a finished agent new work, and the call's result
	 * is that work's answer, as a new agent's is. Absent for a call that starts a new agent.
	 */
	readonly delegation?: ToolActivityDelegation;
	/**
	 * The call invokes `tool` of the MCP server `server`, passing the `args` of the call's input.
	 * A client that speaks MCP identity natively, such as an ACP editor, shows the call as that
	 * server tool rather than as the tool that carried it.
	 */
	readonly mcp?: ToolActivityMcp;
}

/** The server id and the server's own name of the tool an MCP tool call invokes. */
export interface ToolActivityMcp {
	readonly server: string;
	readonly tool: string;
}

export const TOOL_ACTIVITY_DELEGATIONS = ["steer", "continue"] as const;

export type ToolActivityDelegation = (typeof TOOL_ACTIVITY_DELEGATIONS)[number];

/**
 * How the work behind one activity fact stands, for a call whose work outlives it (one agent of an
 * `agent` call): `running`, or how it ended. Work not begun yet has no state.
 */
export const TOOL_ACTIVITY_STATUSES = ["running", "completed", "failed", "killed"] as const;

export type ToolActivityStatus = (typeof TOOL_ACTIVITY_STATUSES)[number];

/** The latest progress a background call reported about itself; shown, never interpreted. */
export interface ToolProgressFact {
	readonly name?: string;
	readonly description?: string;
	readonly phases?: readonly string[];
	readonly phase?: string;
}
