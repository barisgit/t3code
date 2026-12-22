import type { Json } from "@repo/data";
import type { OwnerSnapshot, SettingsKeyPath } from "./settings";

/** A host-wide projected item. The pair (topic, key) identifies it. */
export type HostDataItem = {
	readonly topic: string;
	readonly key: string;
	readonly value: Json;
};

export type HostDataRemoval = {
	readonly topic: string;
	readonly key: string;
	readonly removed: true;
};

/** Replaces the projected state of a settings owner without repeating its declared schema. */
export type SettingsDataUpdate = {
	readonly topic: "settings";
	readonly key: string;
	readonly value: Omit<OwnerSnapshot, "schema">;
	readonly paths: readonly SettingsKeyPath[];
};

export type HostDataChange =
	| {
			readonly cursor: string;
			readonly changes: readonly (HostDataItem | HostDataRemoval | SettingsDataUpdate)[];
	  }
	| { readonly cursor: string; readonly reset: true };

export const HOST_DATA_PAGE_LIMIT = 200;

/** Three named topics (settings, models, accounts) and room for 32 client documents. */
export const HOST_DATA_TOPIC_LIMIT = 3 + 32;

/** Default encoded Session frame budget, also used to admit transportable host-data items. */
export const SESSION_WIRE_MAX_FRAME_BYTES = 8 * 1024 * 1024;

export interface HostDataList {
	readonly topics: readonly string[];
	/** A continuation from the preceding page for the same topics. */
	readonly page?: string;
	readonly limit?: number;
}

export type HostDataPage = {
	readonly items: readonly HostDataItem[];
	readonly next?: string;
	/** The feed position on the first page only. Watch from here after reading all pages. */
	readonly cursor?: string;
};

export interface HostDataWatch {
	readonly topics: readonly string[];
	readonly after: string;
	readonly signal: AbortSignal;
}

/** The host-wide reads of a client, independent of its Session handles. */
export interface HostDataClient {
	readonly host: {
		list(options: HostDataList): Promise<HostDataPage>;
		watch(options: HostDataWatch): AsyncIterable<HostDataChange>;
	};
}

/** A continuation is a key position, not a feed cursor or an offset into a mutable list. */
export function hostDataPageAfter(item: Pick<HostDataItem, "key" | "topic">): string {
	return JSON.stringify([item.key, item.topic]);
}
