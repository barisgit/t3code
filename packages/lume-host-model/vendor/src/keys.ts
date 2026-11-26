// The kernel keys a host gives the Sessions it creates, and the keys a list's typed filters lower
// to. A key is compared whole and never parsed; every package that makes or matches one calls
// these, so the format is written once.

import type { SessionCheckout, SessionQuery } from "@repo/session-model";
import type { Checkout } from "./checkouts";

/** A kernel key a host makes: a workspace's or a checkout's. */
export type SessionKey = `repo:${string}` | `checkout:${string}`;

/** The key of a workspace: every root and fork a host opened in any checkout of it. */
export function workspaceKey(workspace: string): SessionKey {
	return `repo:${workspace}`;
}

/**
 * The key of a checkout's place: `checkout:` and the JSON of `[target, folder]`. A target name
 * holds `/`, `:` and spaces (`laptop/ssh:build box`) and a folder anything, so only an injective
 * encoding keeps two places apart. The workspace is no part of it: a place is found before its
 * workspace is resolved, and `repo:` keys the workspace.
 */
export function checkoutKey({ target, folder }: SessionCheckout): SessionKey {
	return `checkout:${JSON.stringify([target, folder])}`;
}

/** The keys of a root or fork whose main checkout is `main`: its workspace's, then its place's. */
export function sessionKeys(main: Checkout): readonly [SessionKey, SessionKey] {
	return [workspaceKey(main.workspace), checkoutKey(main)];
}

/**
 * The key a list's `workspace` or `checkout` lowers to, or none when it gives neither. The query
 * is a checked one (`checkedSessionQuery`), which gives at most one of them, and its checkout
 * names its target: only the host knows its own machine's name.
 */
export function queryKey(
	query: Pick<SessionQuery, "workspace"> & { readonly checkout?: SessionCheckout | undefined },
): SessionKey | undefined {
	if (query.workspace !== undefined) return workspaceKey(query.workspace);
	return query.checkout === undefined ? undefined : checkoutKey(query.checkout);
}
