import { describeAccountLimit, type ModelLimits, needsSignInOnly } from "@repo/protocol";

/** The end of a turn that account routing could not place: one heading and one line per model. */
export interface AccountLimitLines {
	readonly heading: string;
	readonly lines: readonly string[];
}

/**
 * The text of a turn that ended with `limits`: `Every <provider label> account is limited` when
 * every limited model belongs to one provider (`Every account is limited` otherwise), then each
 * model's accounts with their reset times in local time. With several models each line starts
 * with `<provider label> <model id>:`. A model reads its provider by the `providerLabel` its
 * limits carry, else by the provider id. When every limited model is on a pinned provider the
 * heading is `The pinned <provider label> account is limited` (`The pinned accounts are limited`
 * for several providers), since the lines then hold the pinned account alone. When every account
 * of every model only needs signing in, the heading says so instead of calling them limited:
 * `Every <provider label> account needs sign-in`, `The pinned accounts need sign-in`. Undefined
 * when `limits` names no model.
 */
export function formatAccountLimits(
	limits: readonly ModelLimits[],
	now: Date = new Date(),
): AccountLimitLines | undefined {
	if (limits.length === 0) return undefined;

	// Provider id to the name shown for it; the heading needs the set of providers.
	const providers = new Map(
		limits.map((entry) => {
			const { providerId } = splitModelRef(entry.model);
			return [providerId, entry.providerLabel ?? providerId] as const;
		}),
	);
	const [only] = providers.values();
	const named = providers.size === 1 && only !== undefined ? `${only} ` : "";
	const signIn = limits.every((entry) => needsSignInOnly(entry.accounts));
	const state = signIn ? "needs sign-in" : "is limited";
	const pinned =
		named === ""
			? `The pinned accounts ${signIn ? "need sign-in" : "are limited"}`
			: `The pinned ${named}account ${state}`;
	const heading = limits.every((entry) => entry.pinned) ? pinned : `Every ${named}account ${state}`;

	const lines = limits.map((entry) => {
		const accounts = entry.accounts
			.map((account) => describeAccountLimit(account, now))
			.join(" · ");
		if (limits.length === 1) return accounts;

		const { providerId, modelId } = splitModelRef(entry.model);
		const label = entry.providerLabel ?? providerId;
		return `${label === "" ? "" : `${label} `}${modelId}: ${accounts}`;
	});
	return { heading, lines };
}

function splitModelRef(ref: string): { providerId: string; modelId: string } {
	const separator = ref.indexOf("/");
	return separator < 0
		? { providerId: "", modelId: ref }
		: { providerId: ref.slice(0, separator), modelId: ref.slice(separator + 1) };
}
