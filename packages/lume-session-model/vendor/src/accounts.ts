// The accounts contract of a connected client: account rows on the `accounts` host-data topic,
// the sign-in flow's steps and the account operations. Rows and steps are already safe to show:
// they never hold a credential, a pasted answer, a provider payload or a raw store error.

/** Account rows keyed by `accountKey`, beside the service's `ACCOUNTS_STATUS_KEY` item. */
export const ACCOUNTS_TOPIC = "accounts";

/** The availability and orphan preferences item on `ACCOUNTS_TOPIC`. */
export const ACCOUNTS_STATUS_KEY = "status";

/** The account service's availability and last confirmed orphan preferences on `ACCOUNTS_TOPIC`. */
export interface AccountStatus {
	readonly available: boolean;
	/** A safe diagnostic when the account service cannot serve. */
	readonly reason?: string;
	/** Preference keys last confirmed to have no account record; empty before the first confirmation. */
	readonly orphans: readonly string[];
}

/** The item key of an account row on `ACCOUNTS_TOPIC`. */
export function accountKey(accountId: string): string {
	return `account:${accountId}`;
}

/** At most this many readings answer one `accounts.history` page. */
export const ACCOUNT_HISTORY_PAGE_LIMIT = 500;

/**
 * Where an account stands for model calls. `ready`: a usable login; `saved`: a stored API key,
 * which saving never tests; `needs-sign-in`: the login was invalidated, or its token is past its
 * expiry with no refresh token; `signed-out`: no credential, the account's facts and
 * preferences kept.
 */
export type AccountState = "ready" | "saved" | "needs-sign-in" | "signed-out";

/** An account's preferences, the `accounts` settings owner's fields under `accounts.<id>`. */
export interface AccountPreferences {
	/** The name the user gave the account; absent while it has none of its own. */
	readonly label?: string;
	/** Positive; 1 when unset. Lower runs first. */
	readonly priority: number;
	/** Taken out of routing. */
	readonly off: boolean;
	/** A fraction of a quota window, 0 to 1. Shown and edited; routing does not read it. */
	readonly reserve?: number;
	/** A spending limit. Shown and edited; routing does not read it. */
	readonly limit?: { readonly usd: number };
}

/** One quota window as the provider reported it at the reading's time. */
export interface AccountQuotaWindow {
	readonly id: string;
	readonly meter?: string;
	readonly scope: "key" | "account";
	readonly durationMinutes?: number;
	/** 0 to 1; absent for a window the provider reported only as blocked. */
	readonly usedFraction?: number;
	/** Epoch milliseconds; absent when the provider gave none ("reset unknown"). */
	readonly resetsAt?: number;
	readonly blocked?: boolean;
	readonly kind?: string;
	readonly amount?: { readonly used?: number; readonly limit?: number; readonly currency?: string };
}

/**
 * An account's quota view: the latest reading of each window of its current login. `partial`:
 * some stored parts could not be read; `unreadable`: the latest reading could not be read at all,
 * with `reason` saying why. An account with no reading has no `quota`.
 */
export interface AccountQuota {
	readonly status: "ok" | "partial" | "unreadable";
	readonly reason?: "damaged" | "newer-version";
	/** Epoch milliseconds of the reading. */
	readonly at?: number;
	readonly windows: readonly AccountQuotaWindow[];
	readonly resetCredits?: {
		readonly available: number;
		readonly usableNow?: boolean;
		readonly expiresAt?: number;
	};
}

/** One account, as every client reads it. */
export interface AccountRow {
	readonly accountId: string;
	readonly provider: string;
	/**
	 * The preferred label, else the reported label, else the provider's name and the id.
	 * Collisions within a provider add a display-only account id suffix while they last.
	 */
	readonly label: string;
	/** What the provider reported about who signed in (an email, a masked key label). */
	readonly identity?: string;
	readonly state: AccountState;
	/** `stored` accounts are minted at sign-in; `environment` is the read-only `env:<provider>`. */
	readonly source: "stored" | "environment";
	/** The variable an environment account is read from. */
	readonly envVar?: string;
	readonly credential?: "api-key" | "oauth";
	readonly plan?: string;
	/** The models it serves. */
	readonly models: "all" | readonly string[];
	/** The first usable account of its provider in `compareAccounts` order. */
	readonly active: boolean;
	readonly preferences: AccountPreferences;
	readonly quota?: AccountQuota;
}

/**
 * The listing order: the environment account first, then by priority, the active account first
 * within its priority, then by `accountId`. Clients sort rows of one provider with it.
 */
export function compareAccounts(a: AccountRow, b: AccountRow): number {
	if (a.source !== b.source) return a.source === "environment" ? -1 : 1;
	if (a.preferences.priority !== b.preferences.priority)
		return a.preferences.priority - b.preferences.priority;
	if (a.active !== b.active) return a.active ? -1 : 1;
	if (a.accountId === b.accountId) return 0;
	return a.accountId < b.accountId ? -1 : 1;
}

/**
 * One step of a host-run sign-in. `open`: a link the user opens, completing on the host's own
 * callback; `device`: a code the user confirms at the provider, nothing sent back; `paste`: waits
 * for one `accounts.answer` naming its `stepId` (an API key has `secret: true`; a browser callback
 * only the host's loopback receives names `loopback`, where a client on the browser's machine may
 * listen and answer with the URL it caught). `done` and `failed` end the flow.
 */
export type SignInStep =
	| { readonly kind: "open"; readonly url: string }
	| { readonly kind: "device"; readonly url: string; readonly userCode: string }
	| {
			readonly kind: "paste";
			readonly stepId: string;
			readonly prompt: string;
			readonly url?: string;
			readonly secret: boolean;
			readonly loopback?: string;
	  }
	| {
			readonly kind: "done";
			/** The account saved or renewed; a renewal of another stored account names it. */
			readonly accountId: string;
			/** A different account was added than the row the flow started from. */
			readonly added?: true;
			/** The sign-in matched a ready stored account or key, named by `accountId`; nothing was stored. */
			readonly duplicate?: true;
	  }
	| {
			readonly kind: "failed";
			/** A short plain message of the product. */
			readonly reason: string;
	  };

/** Every item of an `accounts.signIn` stream; the first carries the flow's first step. */
export interface SignInProgress {
	readonly flowId: string;
	readonly step: SignInStep;
}

export interface AccountsSignIn {
	readonly provider: string;
	/** One of the provider's sign-in method ids on the `models` topic. */
	readonly method: string;
	/** Sign this account in again. */
	readonly accountId?: string;
	/** A Session whose extensions declare the provider; reached as a send to it. */
	readonly session?: string;
	readonly signal?: AbortSignal;
}

export interface AccountsAnswer {
	readonly flowId: string;
	readonly stepId: string;
	readonly text: string;
}

export interface AccountsFlow {
	readonly flowId: string;
}

export interface AccountTarget {
	readonly accountId: string;
}

/** The outcome of spending a reset credit; the account's new quota arrives as its row. */
export type ResetCreditOutcome =
	| { readonly used: true }
	| { readonly used: false; readonly reason: string };

export interface AccountsHistory {
	readonly accountId: string;
	/** A window id of the account's quota view. */
	readonly window: string;
	/** The `next` of the preceding page. */
	readonly before?: string;
	/**
	 * Requests above `ACCOUNT_HISTORY_PAGE_LIMIT` are clamped.
	 * @asType integer
	 * @minimum 1
	 */
	readonly limit?: number;
	/** Reaches the accounts of a provider this Session's extensions declare. */
	readonly session?: string;
}

export interface AccountReading {
	/** Epoch milliseconds. */
	readonly at: number;
	readonly usedFraction: number;
	readonly resetsAt?: number;
}

/** Readings newest first; `next` continues while older ones remain. */
export interface AccountHistoryPage {
	readonly readings: readonly AccountReading[];
	readonly next?: string;
	/** The account's history could not be read whole. */
	readonly unreadable?: "damaged" | "newer-version";
}

/**
 * The account calls of a connected client. A flow belongs to the connection that started it: an
 * answer or cancel from another connection is `not-found`, and closing the connection, aborting
 * `signal` or `cancel` ends it. Unknown and `env:<provider>` accounts are refused, not failed.
 */
export interface AccountsClient {
	readonly accounts: {
		signIn(options: AccountsSignIn): AsyncIterable<SignInProgress>;
		answer(options: AccountsAnswer): Promise<null>;
		cancel(options: AccountsFlow): Promise<null>;
		signOut(options: AccountTarget): Promise<null>;
		remove(options: AccountTarget): Promise<null>;
		refresh(options: AccountTarget): Promise<null>;
		useResetCredit(options: AccountTarget): Promise<ResetCreditOutcome>;
		history(options: AccountsHistory): Promise<AccountHistoryPage>;
	};
}

/**
 * The account effects a program supplies to a host, which serves them to its clients. A flow is
 * named by id alone: whoever serves the calls binds each flow to its connection and cancels it by
 * aborting `signIn`'s signal, so there is no `cancel`.
 */
export type AccountsService = Omit<AccountsClient["accounts"], "signIn" | "cancel"> & {
	/** Live flow ids are unique across the service. Aborting the signal cancels the flow. */
	signIn(options: AccountsSignIn & { readonly signal: AbortSignal }): AsyncIterable<SignInProgress>;
};

/** The message of every account call to a host or server that serves no accounts. */
export const ACCOUNTS_UNAVAILABLE = "This host serves no accounts.";

/**
 * Why an account request was refused rather than failed: `not-found` for an unknown account, an
 * `env:<provider>` account where a stored one is needed, or a flow this caller does not hold;
 * `invalid` for an answer to a step that takes none, a used or stale `stepId`, or a method the
 * provider does not offer; `unavailable` when the host serves no accounts
 * (`ACCOUNTS_UNAVAILABLE`). The message is a short product message holding no answer text.
 */
export class AccountRefused extends Error {
	constructor(
		readonly code: "invalid" | "not-found" | "unavailable",
		message: string,
	) {
		super(message);
		this.name = "AccountRefused";
	}
}
