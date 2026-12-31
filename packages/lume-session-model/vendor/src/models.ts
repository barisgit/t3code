// The model catalogue as host data, the choice made for one Session, and the role and preset
// choices a picker lists: shapes a host publishes and a client sends, with no catalogue or Session
// logic of their own.

/** The host-data topic of the model catalogue and the favourites. */
export const MODELS_TOPIC = "models";

/** One model a host can call. `ref` is `provider/model`, without a thinking level. */
export type CatalogueModel = {
	readonly ref: string;
	readonly provider: string;
	readonly name: string;
	/** The thinking levels the model accepts, in order; empty when it takes none. */
	readonly thinking: readonly string[];
	/** Context window in tokens, when known. */
	readonly contextWindow?: number;
	/** Base price in dollars per million tokens, when known; never priced as free when unknown. */
	readonly price?: { readonly inputPerMTok: number; readonly outputPerMTok: number };
};

/** A way to sign in to a provider: `id` is what a sign-in names, `label` what a screen shows. */
export type SignInMethod = {
	readonly id: string;
	readonly label: string;
};

export type CatalogueProvider = {
	readonly id: string;
	readonly label: string;
	/** Empty for a provider that needs no sign-in or none this host can run. */
	readonly signIn: readonly SignInMethod[];
};

/** What a composing program gives a host to publish: its models and providers. */
export interface ModelCatalogue {
	readonly models: readonly CatalogueModel[];
	readonly providers: readonly CatalogueProvider[];
}

/**
 * The `models` topic keys `model:<ref>`, `provider:<id>`, `favorites` and `recent`.
 * Favourites are exact specs in stored order. Recent picks are newest first, absent without history.
 */
export type ModelsItem =
	| ({ readonly kind: "model" } & CatalogueModel)
	| ({ readonly kind: "provider" } & CatalogueProvider)
	| { readonly kind: "recent"; readonly refs: readonly string[] }
	| { readonly kind: "favorites"; readonly refs: readonly string[] };

/**
 * A choice for one Session, applied from its next turn. `model` is a reference without a level
 * and `thinking` its level; `thinking` alone keeps the model in force. `role` names an agent
 * harness or a role entry, under `preset` when both are given. At least one field is given.
 */
export interface SessionSelect {
	/** Clear one override using the current role and preset. Exclusive with other edits. */
	readonly auto?: "model" | "thinking";
	readonly session: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly preset?: string;
	readonly role?: string;
}

/** Choosing for a Session, a host's call beside the Session `Client`'s. */
export interface SelectionClient {
	readonly sessions: {
		/** Resolves once the choice is recorded in the Session's log. */
		select(options: SessionSelect): Promise<void>;
	};
}

/** A host-declared role choice, projected without its prompt, tools or settings. */
export interface RoleChoice {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly color?: string;
	/** The head of the role's configured model chain under the preset, not the next invocation. */
	readonly model?: string;
}

/** A preset and the role its parentless start resolves; display colour and model are that role's. */
export interface PresetChoice extends RoleChoice {
	readonly role: string;
}

export interface RoleCatalogueQuery {
	/** Resolve these edits against a new parentless start without opening it. */
	readonly preview?: {
		readonly preset?: string;
		readonly role?: string;
		readonly model?: string;
		readonly thinking?: string;
	};
	/** The current preset's id; omit to read choices with no preset applied. */
	readonly preset?: string;
}

/** Parentless role choices under the given preset, and preset choices independent of it. */
export interface RoleCatalogue {
	readonly preview?: {
		readonly preset?: string;
		readonly role?: string;
		readonly harness?: string;
		readonly model?: string;
		readonly thinking?: string;
	};
	readonly roles: readonly RoleChoice[];
	readonly presets: readonly PresetChoice[];
}

/**
 * A host-wide read of what a picker lists, independent of Session write authority: it records
 * nothing, and `sessions.select` decides each choice on its own.
 */
export interface RoleCatalogueClient {
	readonly roles: {
		catalogue(query: RoleCatalogueQuery): Promise<RoleCatalogue>;
	};
}
