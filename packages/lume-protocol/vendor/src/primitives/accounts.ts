/**
 * The account whose credential served a model call; `identity` is its provider-side identity and
 * `login` the opaque id of the sign-in that holds the credential (not a secret).
 */
export interface StepAccount {
	readonly name: string;
	readonly identity?: string;
	readonly login?: string;
}

/** Why a Session left one account for another. */
export type AccountMoveReason = "quota" | "relogin_required" | "unavailable";

/** An account that was unusable for a model, and why. */
export interface AccountLimit {
	readonly account: string;
	readonly reason: "quota" | "relogin_required";
	/** Epoch milliseconds when the limit is expected to lift; absent when unknown. */
	readonly resetsAt?: number;
}

/** Every account of one model's provider that was unusable when routing exhausted the chain. */
export interface ModelLimits {
	readonly model: string;
	/** The provider's display name when the host had one; surfaces read the provider by id without it. */
	readonly providerLabel?: string;
	readonly accounts: readonly AccountLimit[];
	/** The Session pins the provider: `accounts` holds the pinned account, not all of them. */
	readonly pinned?: true;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/**
 * What one unusable account reads as: `<name> needs sign-in`, `<name> until <reset>` for a quota
 * with a known reset, else `<name> reset unknown`. The reset is local time: `16:40` on the day of
 * `now`, `Mon 08:00` on any other.
 */
export function describeAccountLimit(limit: AccountLimit, now: Date): string {
	if (limit.reason === "relogin_required") return `${limit.account} needs sign-in`;
	if (limit.resetsAt === undefined) return `${limit.account} reset unknown`;

	const reset = new Date(limit.resetsAt);
	const clock = `${String(reset.getHours()).padStart(2, "0")}:${String(reset.getMinutes()).padStart(2, "0")}`;
	const when =
		reset.toDateString() === now.toDateString() ? clock : `${WEEKDAYS[reset.getDay()]} ${clock}`;
	return `${limit.account} until ${when}`;
}

/**
 * Whether signing in again is the whole remedy for `accounts`: at least one is listed and every one
 * needs sign-in. A set with any quota limit reads as limited, since signing in alone would not
 * make it usable.
 */
export function needsSignInOnly(accounts: readonly AccountLimit[]): boolean {
	return accounts.length > 0 && accounts.every((limit) => limit.reason === "relogin_required");
}
