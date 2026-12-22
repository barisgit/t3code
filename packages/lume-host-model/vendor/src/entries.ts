import type { Json } from "@repo/data";

/** A record an extension wrote, as it is stored: its owner, its kind, the kind's version, data. */
export interface EntryRecord {
	readonly owner: string;
	readonly kind: string;
	readonly version: number;
	readonly data: Json;
}

/**
 * How a host reads a record. `read`: its owner is active, declares the kind, and the data parsed
 * (an older version upgraded first). `raw`: the record as stored, named by owner and kind, because
 * the owner is absent, does not declare the kind, or the data did not parse; a client shows it as
 * a named record instead of dropping it.
 */
export type EntryRead =
	| { readonly status: "read"; readonly owner: string; readonly kind: string; readonly data: Json }
	| {
			readonly status: "raw";
			readonly owner: string;
			readonly kind: string;
			readonly version: number;
			readonly data: Json;
			readonly reason: "owner-absent" | "kind-unknown" | "invalid";
	  };
