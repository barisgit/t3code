import type { Json, JsonObject, JsonSchema } from "@repo/data";

/** A field in an owner or client document; arrays are edited whole. */
export type SettingsKeyPath = readonly string[];
export type SettingsIssueCode = "invalid" | "required" | "unknown" | "env-name-conflict";

/** A projected issue; a hidden field carries only its safe path and code. */
export interface SettingsIssue {
	readonly path: SettingsKeyPath;
	readonly code: SettingsIssueCode;
	readonly message?: string;
}

/** The source of an override made outside the settings file; its value is never shown. */
export type SettingsSupplier = { readonly env: string } | { readonly flag: string };
export type SettingsOverrideSource =
	| SettingsSupplier
	| { readonly preset: string; readonly value: Json }
	| { readonly repository: string; readonly value: Json };
export interface SettingsOverride {
	readonly path: SettingsKeyPath;
	readonly source: SettingsOverrideSource;
}

/** A projected owner problem and its source, without hidden values. */
export interface SettingsProblem {
	readonly source:
		| { readonly file: string }
		| { readonly preset: string }
		| { readonly declaration: string };
	readonly message: string;
	readonly issues: readonly SettingsIssue[];
	readonly remedy?: string;
}

/** One owner as a client sees it, without secret, environment or launch values. */
export interface OwnerSnapshot {
	readonly owner: string;
	readonly schema: JsonSchema;
	readonly value: JsonObject;
	readonly overrides: readonly SettingsOverride[];
	readonly problems: readonly SettingsProblem[];
	readonly restricted: boolean;
}

/** One member of an atomic client document write. */
export type ClientEdit =
	| { readonly set: SettingsKeyPath; readonly value: Json }
	| { readonly reset: SettingsKeyPath };

/** An applied write: the changed projected paths. */
export interface SettingsWritten {
	readonly changed: readonly SettingsKeyPath[];
}

export interface SettingsOwner {
	readonly owner: string;
}
export interface SettingsView extends SettingsOwner {
	readonly session: string;
}
export interface SettingsReset extends SettingsOwner {
	readonly path: SettingsKeyPath;
}
export interface SettingsSet extends SettingsReset {
	readonly value: Json;
}
/** Maximum atomic client document edits in one wire request. */
export const CLIENT_SETTINGS_BATCH_LIMIT = 256;

export interface ClientSettingsWrite {
	readonly name: string;
	readonly changes: readonly ClientEdit[];
}
export interface ModelsFavorite {
	readonly ref: string;
	readonly on: boolean;
}

/** The settings calls of a connected client, not part of the extension Session client. */
export interface SettingsClient {
	readonly settings: {
		view(options: SettingsView): Promise<OwnerSnapshot>;
		set(options: SettingsSet): Promise<SettingsWritten>;
		reset(options: SettingsReset): Promise<SettingsWritten>;
		repair(options: SettingsOwner): Promise<SettingsWritten>;
	};
	readonly clientSettings: {
		write(options: ClientSettingsWrite): Promise<SettingsWritten>;
	};
	readonly models: {
		favorite(options: ModelsFavorite): Promise<SettingsWritten>;
	};
}

/** Why an otherwise valid settings request could not be applied. */
export type SettingsRefusal =
	| { readonly code: "invalid"; readonly issues: readonly SettingsIssue[] }
	| { readonly code: "unavailable"; readonly source?: SettingsSupplier }
	| { readonly code: "too-large" };

/** A host-side refusal, carried as error data over the wire. */
export class SettingsRejected extends Error {
	constructor(
		message: string,
		readonly refusal: SettingsRefusal,
	) {
		super(message);
		this.name = "SettingsRejected";
	}
}
