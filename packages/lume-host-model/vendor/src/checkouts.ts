import type { Json, JsonObject } from "@repo/data";
import type { SessionInfo } from "@repo/session-model";
import { z } from "zod";

/**
 * A workspace: one Git repository across its clones, machines and worktrees (`git:` and a digest
 * of its origin or root commit), or one folder outside any repository on one target
 * (`folder:<target>:<folder>`).
 */
export type WorkspaceId = `git:${string}` | `folder:${string}`;

/** Where a Session's files are: its workspace, the target holding them and the folder there. */
export type Checkout = {
	readonly workspace: WorkspaceId;
	/** The full name of the target, as the Session's host names it (`laptop/ssh:build-box`). */
	readonly target: string;
	/** The absolute real path of the opened folder on the target. */
	readonly folder: string;
};

/** The version of the `checkouts` member a host writes in a Session's create-time `meta`. */
export const CHECKOUTS_VERSION = 1;

/** The `checkouts` member of a Session's `meta`; the first item is the main checkout. */
export type Checkouts = {
	readonly v: typeof CHECKOUTS_VERSION;
	readonly items: readonly Checkout[];
};

const checkoutSchema = z.strictObject({
	workspace: z.string().regex(/^(?:git|folder):./),
	target: z.string().min(1),
	folder: z.string().min(1),
});
const checkoutsSchema = z.strictObject({
	v: z.literal(CHECKOUTS_VERSION),
	items: z.array(checkoutSchema),
});

/** The `checkouts` member for `items`, as a host records it in a Session's create-time `meta`. */
export function checkoutsMember(items: readonly Checkout[]): Checkouts {
	return { v: CHECKOUTS_VERSION, items };
}

/**
 * The checkouts a Session recorded at creation, main first. A Session created without the member,
 * every one written before hosts recorded checkouts included, has none: never the reading host's
 * folder. A member of another version, or a malformed one, throws.
 */
export function checkoutsOf(info: Pick<SessionInfo, "meta">): readonly Checkout[] {
	const member = objectOf(info.meta)?.checkouts;
	if (member === undefined) return [];
	const version = objectOf(member)?.v ?? null;
	if (version !== CHECKOUTS_VERSION)
		throw new TypeError(
			`The Session's checkouts are version ${JSON.stringify(version)}; this reader knows ${CHECKOUTS_VERSION}.`,
		);
	const parsed = checkoutsSchema.safeParse(member);
	if (!parsed.success) throw new TypeError("The Session's checkouts record is malformed.");
	// The schema checked each workspace's prefix.
	return parsed.data.items as readonly Checkout[];
}

function objectOf(value: Json | undefined): JsonObject | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as JsonObject;
}
