import type { AssetRef } from "../primitives/assets";

/**
 * The build that writes a Session changed: the host appended the first entry of a worker running
 * another build than the one that wrote before it. The host decides that and which way the build
 * moved; a client never compares writers. Never part of model history. Clients show it as one
 * muted row at its position.
 */
export interface BuildChangedEntry {
	readonly kind: "build_changed";
	readonly version: 1;
	/** Names the new build, opaque to clients. */
	readonly buildId: string;
	/** When an installed build was built (ISO-8601); absent for a build that has no build time. */
	readonly builtAt?: string;
	/**
	 * Whether the host knows the new build to be built after the previous writer's. False when it
	 * is older, or when either build has no build time to compare.
	 */
	readonly newer: boolean;
	/**
	 * The directory a build that is not an installed one runs from, as the host shows it: its home
	 * directory abbreviated to `~`. Absent for an installed build.
	 */
	readonly checkoutPath?: string;
}

/**
 * What the Session sent its model, written before a request that differs from the Session's
 * previous one. A record for readers of the Session's log: `session.entries` carries it only when
 * the caller selects it with `kinds`, so a client's history never lists it. Each text is an
 * `asset://blob/<sessionId>/<sha256>` reference that `asset.resolve` reads from the Session.
 */
export interface RequestManifestEntry {
	readonly kind: "request_manifest";
	readonly version: 1;
	/** The canonical `<provider>/<model>` reference the request called. */
	readonly model: string;
	readonly role?: string;
	/** The final, masked system text; absent when the request sent none. */
	readonly system?: AssetRef;
	/** The tool declarations in the order they were sent. */
	readonly tools: readonly { readonly name: string; readonly content: AssetRef }[];
	/** The extensions active in the request, sorted by id. */
	readonly extensions: readonly { readonly id: string; readonly version: string }[];
}
