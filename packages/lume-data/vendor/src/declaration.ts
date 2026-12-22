import { isJsonValue, type Json } from "./json";

/** No requirement: the empty requirement set, and an empty supply. */
export type None = Record<never, never>;

/**
 * A declaration token: plain data a tool lists in `declares`. This package defines the shape; the
 * package that owns a concept exports its tokens (`port.files` from the ports package,
 * `repeatability.external` and `releaseAfter(ms)` from the Session model), so declaring one imports no
 * kernel and no Session. `kind` is the token's identity: requirements are keyed by it, and
 * {@link declaration} refuses a kind already minted in the process, so a token whose data varies
 * (`releaseAfter(ms)`) is minted once and copied with its data, `{ ...release, data }`. `needs` is
 * type only: what a tool declaring the token receives on `ctx`; `requirement` says the same at run
 * time, so a check of a tool whose type was erased can tell a port from plain data.
 */
export interface Declaration<
	K extends string = string,
	Needs extends object = None,
	R extends boolean = boolean,
> {
	readonly kind: K;
	readonly data: Json;
	/** True when a wrap must supply `needs` before the tool runs (a port); false for plain data (an effect). */
	readonly requirement: R;
	readonly needs?: Needs;
}

/** Kinds minted in this process: one owner per kind. */
const minted = new Set<string>();

/**
 * For a package that owns a concept: makes its token, once per kind in the process. Kinds are
 * namespaced by owner: `port.files`. A token with `needs` is a requirement and says so, so it
 * cannot be minted as plain data. Throws for a kind already minted and for data that is not JSON:
 * both are mistakes in the minting package, found when it loads.
 */
export function declaration<const K extends string>(
	kind: K,
	data: Json,
): Declaration<K, None, false>;
export function declaration<const K extends string, Needs extends object = None>(
	kind: K,
	data: Json,
	options: { readonly requirement: true },
): Declaration<K, Needs, true>;
export function declaration(
	kind: string,
	data: Json,
	options?: { readonly requirement: true },
): Declaration {
	if (kind === "") throw new TypeError("A declaration kind is empty.");
	if (minted.has(kind)) throw new TypeError(`Declaration kind ${kind} is already minted.`);
	if (!isJsonValue(data)) throw new TypeError(`Declaration ${kind} has data that is not JSON.`);

	minted.add(kind);
	return Object.freeze({ kind, data, requirement: options?.requirement === true });
}
