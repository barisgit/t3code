import type { SessionEntry } from "@repo/protocol";

/** The wire entry the host writes when it contains an extension's failure. */
export type ExtensionFailureEntry = Extract<SessionEntry, { readonly kind: "extension_failure" }>;

/**
 * How every client words a contained extension failure: a `heading` that names the extension and
 * where the host contained it, then the `reason`. Terminal clients show the two apart (heading in
 * the error role); plain output joins them.
 */
export function formatExtensionFailure(entry: ExtensionFailureEntry): {
	readonly heading: string;
	readonly reason: string;
} {
	const where = entry.subject === undefined ? entry.seam : `${entry.seam} ${entry.subject}`;
	return { heading: `Extension ${entry.ext} failed (${where}):`, reason: entry.reason };
}
