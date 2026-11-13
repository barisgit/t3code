/** What a client may pick for a Session, and the state its picker needs; minor 11. */

/** A model a Session may run, as a picker lists it. */
export interface SessionModelChoice {
	/** The model reference, with a `:<thinking>` suffix when the host lists that exact spec. */
	readonly ref: string;
	readonly name: string;
	readonly provider: string;
	readonly contextWindow?: number;
	/** The user's favorite; the host lists favorites first. */
	readonly favorite?: true;
}

/**
 * One preset and one of its roles that can run a top-level Session. Picking it runs the Session
 * as that pair, whatever pair it ran as.
 */
export interface SessionRoleChoice {
	readonly preset: string;
	readonly role: string;
	readonly description?: string;
	/** The head of the pair's model list, as the host writes a model spec. */
	readonly model?: string;
	/** The pair the Session runs now; absent on every choice while a model choice replaces it. */
	readonly current?: true;
}

/** The thinking levels of the Session's model, in ascending order. Absent for a model without. */
export interface SessionThinking {
	readonly levels: readonly string[];
	/** The level the Session's next step asks for, when one is chosen. */
	readonly current?: string;
}

/** The result of `session.models`. */
export interface SessionModelsResult {
	/** The Session's model reference, or null before it has one. */
	readonly current: string | null;
	/** Usable models: favorites first, then the rest in the host's picker order. */
	readonly choices: readonly SessionModelChoice[];
	/** Preset and role pairs, each preset's root role first. Absent when the host has no roles. */
	readonly roles?: readonly SessionRoleChoice[];
	readonly thinking?: SessionThinking;
}

/**
 * What `session.choose` applies. The first two act as the host's `/preset` and `/role`, the
 * `model` choice as its `/model` and the `thinking` choice as its `/thinking`.
 */
export type SessionChoice =
	| { readonly kind: "role"; readonly preset: string; readonly role: string }
	| { readonly kind: "model"; readonly model: string }
	| { readonly kind: "thinking"; readonly level: string };

/** The choice was applied; a refused one fails `invalid_request` with the host's reason. */
export interface SessionChooseResult {
	readonly chosen: true;
}
