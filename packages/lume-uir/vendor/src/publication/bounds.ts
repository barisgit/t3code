import { z } from "zod";
import { type View, viewShapeSchema } from "../model/schema";
import { crossNodeIssue } from "./validate";

export const DEFAULT_VIEW_BOUNDS = { maxDepth: 32, maxBytes: 262_144 } as const;

export interface ViewBounds {
	maxDepth: number;
	maxBytes: number;
}

export type ViewBoundsError =
	| { code: "uir_invalid"; message: string }
	| { code: "uir_depth_exceeded"; maxDepth: number; actualDepth: number }
	| { code: "uir_size_exceeded"; maxBytes: number; actualBytes: number }
	| { code: "uir_not_json_safe"; message: string };

export type PublishViewResult = { ok: true; view: View } | { ok: false; error: ViewBoundsError };

/**
 * Nesting depth of objects and arrays, counting `value` itself, or `undefined` when an object
 * contains itself. The walk keeps its own stack, so neither a cycle nor deep nesting can overflow
 * the call stack. An object shared by two branches is not a cycle: only the current path counts.
 */
function depth(value: unknown): number | undefined {
	let deepest = 0;
	const path = new Set<object>();
	// An exit entry is popped once every descendant of its object has been walked.
	const stack: { value: unknown; depth: number; exit?: true }[] = [{ value, depth: 1 }];
	for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
		const current = entry.value;
		if (current === null || typeof current !== "object") continue;
		if (entry.exit) {
			path.delete(current);
			continue;
		}
		if (path.has(current)) return undefined;

		path.add(current);
		deepest = Math.max(deepest, entry.depth);
		stack.push({ value: current, depth: entry.depth, exit: true });
		const children = Array.isArray(current) ? current : Object.values(current);
		for (const child of children) stack.push({ value: child, depth: entry.depth + 1 });
	}
	return deepest;
}

/**
 * The most specific explanation of a failed parse, prefixed with the path it applies to. Zod reports
 * a union whose branches all failed as a bare "Invalid input", which does not say what to fix, so a
 * union issue gives way to the first issue of the branch the value was meant for, or to the issue
 * every branch shares (a missing node). A union with neither, such as a node of unknown kind, is
 * itself the most specific issue.
 */
function issueMessage(issue: z.core.$ZodIssue, prefix: readonly PropertyKey[] = []): string {
	// A branch issue's path is relative to the union that reported it.
	const path = [...prefix, ...issue.path];
	const nearest =
		issue.code === "invalid_union"
			? (intendedBranch(issue.errors)?.[0] ?? sharedIssue(issue.errors))
			: undefined;
	return nearest === undefined
		? `${z.core.toDotPath(path)}: ${issue.message}`
		: issueMessage(nearest, path);
}

/**
 * The branch the value was meant for, or `undefined` when its type or a literal field (such as
 * `kind` or `destructive`) ruled out every branch, or when the rest cannot tell it. Of several,
 * the one whose issues reach deepest into the value, so a disclosure with bad `data.id` is not
 * blamed on the generic semantic branch that refuses its renderer; then the one with the fewest
 * issues. Branches still tied are a guess, which could name a field that is valid, so none wins.
 */
function intendedBranch(
	branches: readonly (readonly z.core.$ZodIssue[])[],
): readonly z.core.$ZodIssue[] | undefined {
	let intended: { issues: readonly z.core.$ZodIssue[]; depth: number } | undefined;
	let tied = false;
	for (const issues of branches) {
		if (issues.some(rulesOutBranch)) continue;

		const depth = Math.max(...issues.map((issue) => issue.path.length));
		const rank =
			intended === undefined ? 1 : depth - intended.depth || intended.issues.length - issues.length;
		if (rank > 0) {
			intended = { issues, depth };
			tied = false;
		} else if (rank === 0) tied = true;
	}
	return tied ? undefined : intended?.issues;
}

/** The one issue every branch reports about the whole value, such as a missing object. */
function sharedIssue(
	branches: readonly (readonly z.core.$ZodIssue[])[],
): z.core.$ZodIssue | undefined {
	const shared = branches[0]?.[0];
	const same = (issues: readonly z.core.$ZodIssue[]) =>
		issues.length === 1 && issues[0]?.path.length === 0 && issues[0].message === shared?.message;
	return shared !== undefined && branches.every(same) ? shared : undefined;
}

/**
 * Whether one issue shows the value was not meant for its branch: the value is not of the branch's
 * type, its discriminator matched no option of a discriminated union, or it misses one of the
 * branch's single-valued fields (`kind: "semantic"`, `destructive: true`).
 */
function rulesOutBranch(issue: z.core.$ZodIssue): boolean {
	// A discriminated union reports an unmatched discriminator as a union without branches.
	if (issue.code === "invalid_union" && issue.errors.length === 0) return true;
	if (issue.path.length === 0)
		return (
			issue.code === "invalid_type" ||
			issue.code === "invalid_value" ||
			issue.code === "invalid_union"
		);
	return issue.path.length === 1 && issue.code === "invalid_value" && issue.values.length === 1;
}

/**
 * Check the whole plain-data view against shape, cross-node rules and bounds. Failures are data;
 * success returns the caller's view, not the schema's stripped copy.
 */
export function publishView(
	view: View,
	bounds: ViewBounds = DEFAULT_VIEW_BOUNDS,
): PublishViewResult {
	// Depth and cycles are checked first: the schema parse and the cross-node rules recurse, so a
	// cyclic or very deep view would overflow the stack in them instead of failing as data.
	const actualDepth = depth(view);
	if (actualDepth === undefined)
		return { ok: false, error: { code: "uir_not_json_safe", message: "UIR contains a cycle" } };
	if (actualDepth > bounds.maxDepth)
		return {
			ok: false,
			error: { code: "uir_depth_exceeded", maxDepth: bounds.maxDepth, actualDepth },
		};

	// The kind-indexed schema reports the issues of the node's own kind instead of every kind's, so
	// its issues lead to the branch the publisher meant more directly than the public schema's.
	const parsed = viewShapeSchema().safeParse(view);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return {
			ok: false,
			error: {
				code: "uir_invalid",
				message: issue === undefined ? "Invalid UIR view" : issueMessage(issue),
			},
		};
	}

	// Cross-node rules run after the schema parse, so the root is a well-formed Node.
	const crossNodeMessage = crossNodeIssue(view.root);
	if (crossNodeMessage)
		return { ok: false, error: { code: "uir_invalid", message: crossNodeMessage } };

	let serialized: string;
	try {
		serialized = JSON.stringify(view);
	} catch (error) {
		return {
			ok: false,
			error: {
				code: "uir_not_json_safe",
				message: error instanceof Error ? error.message : "UIR is not JSON-safe",
			},
		};
	}

	const actualBytes = new TextEncoder().encode(serialized).byteLength;
	if (actualBytes > bounds.maxBytes)
		return {
			ok: false,
			error: { code: "uir_size_exceeded", maxBytes: bounds.maxBytes, actualBytes },
		};
	return { ok: true, view };
}
