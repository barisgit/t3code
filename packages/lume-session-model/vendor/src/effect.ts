import { declaration } from "@repo/data";

/**
 * How a recorded tool or step may be repeated after a crash: plain data the kernel reads by kind.
 * A tool that declares none is `external`.
 */
export const repeatability = Object.freeze({
	/** Rerun freely. */
	pure: declaration("effect.pure", null),
	/** Rerun with the same Call id; the effect dedupes on it. */
	idempotent: declaration("effect.idempotent", null),
	/** Never rerun: an interrupted call is an unknown outcome. */
	external: declaration("effect.external", null),
});
export type Repeatability = (typeof repeatability)[keyof typeof repeatability];

/** How long the model waits for a tool that declares no release, in milliseconds. */
export const DEFAULT_RELEASE_MS = 30_000;

/** The one release token, minted once; each `releaseAfter` copies it with its own data. */
const release = declaration("session.release", DEFAULT_RELEASE_MS);

/**
 * How long the model waits for this tool in a Session before the call is released. Default
 * {@link DEFAULT_RELEASE_MS}. Every call gives the one kind `session.release`, minted once, with
 * `ms` as its data. Throws for a negative or non-finite `ms`, a mistake in the tool's definition.
 */
export function releaseAfter(ms: number): typeof release {
	if (!Number.isFinite(ms) || ms < 0)
		throw new RangeError(`releaseAfter needs a finite, non-negative ms, not ${ms}.`);
	return Object.freeze({ ...release, data: ms });
}
