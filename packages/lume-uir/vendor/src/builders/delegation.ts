import type { ActivityFactJson, MemberFacts } from "../model/tool-card";
import type { Color, Node } from "../model/types";
import { durationLabel } from "../presentation/duration";

/**
 * A Text that clients keep whole when a row is narrow: `min` covers the text, so the cells the
 * row gives it never fall short of its width.
 */
function whole(text: string, extra: { color?: Color; tone?: "warning" | "danger" } = {}): Node {
	return { kind: "text", text, min: [...text].length, ...extra };
}

/** The first line of a label, ending with `…` when more lines follow. */
function firstLine(label: string): string {
	const newline = label.indexOf("\n");
	return newline === -1 ? label : `${label.slice(0, newline).trimEnd()}…`;
}

/**
 * An entry's label as the row reads it: what the entry works on, then its role in the role's
 * colour (`Storage audit  reviewer`). The producer colours the role piece and joins the rest to it
 * with ` · `; a label without a coloured piece reads as given. Items of a batch put the role in
 * parentheses.
 */
function labelPieces(fact: ActivityFactJson, item: boolean): Node[] {
	const spans = fact.labelSpans;
	if (spans === undefined) return [{ kind: "text", text: firstLine(fact.label ?? "agent") }];

	const coloured = spans.filter((span) => span.color !== undefined);
	const role = coloured.map((span) => span.text).join("");
	const color = coloured[0]?.color;
	const label = spans
		.flatMap((span) => (span.color === undefined ? [span.text] : []))
		.join("")
		.replace(/^ · /u, "");
	const rest = firstLine(label);
	const tint = color === undefined ? {} : { color };
	if (role === "") return [{ kind: "text", text: rest }];
	if (rest === "") return [{ kind: "text", text: role, ...tint }];
	return [{ kind: "text", text: rest }, whole(item ? ` (${role})` : `  ${role}`, tint)];
}

/** What a call to an existing entry does with it (`ActivityFactJson.delegation`). */
const VERBS: Readonly<Record<string, string>> = { steer: "steer", continue: "continue" };

/**
 * The heading of a call that delegates work to entries such as agents: `delegate Storage audit
 * reviewer` for one entry (`continue` or `steer` for a call to an existing one), and `delegate 2
 * agents: a (reviewer), b (reviewer)` for several, where each entry is a nested Row a client
 * leaves out whole when the row is narrow. Pass the entries the row stands for. A row that
 * reports on several entries (`member` given) names the group by `agent` instead, since the
 * delegating is done.
 */
export function delegationHeading(
	activity: readonly ActivityFactJson[],
	member?: MemberFacts,
): Node {
	const [first] = activity;
	if (first === undefined) return { kind: "row", children: [{ kind: "text", text: "agent" }] };
	if (activity.length === 1) {
		const verb =
			(first.delegation === undefined ? undefined : VERBS[first.delegation]) ?? "delegate";
		return {
			kind: "row",
			children: [
				{ kind: "text", text: verb },
				{ kind: "text", text: " " },
				...labelPieces(first, false),
			],
		};
	}

	return {
		kind: "row",
		children: [
			{ kind: "text", text: member === undefined ? "delegate" : "agent" },
			{ kind: "text", text: ` ${activity.length} agents:` },
			...activity.map(
				(fact, index): Node => ({
					kind: "row",
					children: [{ kind: "text", text: index === 0 ? " " : ", " }, ...labelPieces(fact, true)],
				}),
			),
		],
	};
}

/** The states whose row says how long the work ran. */
const TIMED_STATES: readonly string[] = ["running", "killed", "answered", "started"];

/**
 * The state an entry's row says, kept whole beside its heading: `answered · 5s`, `running · 3s`,
 * `sent`, `outcome unknown` (warning; plain once a rerun succeeded) or `failed` (danger).
 * Undefined for an entry with no state to say, whose report already says how it went.
 */
export function delegationState(member: MemberFacts): Node | undefined {
	if (member.state === undefined) return undefined;

	const duration =
		TIMED_STATES.includes(member.state) && member.durationMs !== undefined
			? ` · ${durationLabel(member.durationMs)}`
			: "";
	if (member.state === "lost")
		return member.rerunSucceeded === true
			? whole("  outcome unknown · rerun succeeded")
			: whole("  outcome unknown", { tone: "warning" });
	if (member.state === "failed" || member.state === "not sent")
		return whole(`  ${member.state}`, { tone: "danger" });
	return whole(`  ${member.state}${duration}`);
}
