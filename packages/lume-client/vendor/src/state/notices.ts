import type {
	AccountMoveReason,
	CompactionSnapshot,
	CompactionSummarySnapshot,
	EntryId,
	ModelChoice,
	SessionEventEnvelope,
	StepRetrySnapshot,
} from "@repo/protocol";
import {
	type Applied,
	SESSION_ERROR_LIMIT,
	type SessionErrorNotice,
	type SessionEventOf,
	type SessionViewState,
} from "./contracts";
import { withoutDiscardedTools } from "./tools";

/** A failed model step that was discarded and is being retried. */
export interface StepRetryNotice {
	readonly stepIndex: number;
	readonly attempt: number;
	readonly maxRetries: number;
	readonly delayMs: number;
	readonly errorMessage?: string;
}

/** `Retrying in 4s (attempt 2 of 3): <error>`; one line shared by every client surface. */
export function formatStepRetryNotice(notice: StepRetryNotice): string {
	const delay =
		notice.delayMs >= 1000 ? `${Math.ceil(notice.delayMs / 1000)}s` : `${notice.delayMs}ms`;
	const line = `Retrying in ${delay} (attempt ${notice.attempt} of ${notice.maxRetries})`;
	return notice.errorMessage === undefined ? line : `${line}: ${notice.errorMessage}`;
}

/** A failed model step that was discarded; the turn continues on the next model of its chain. */
export interface ModelFallbackNotice {
	readonly stepIndex: number;
	readonly from: ModelChoice;
	readonly to: ModelChoice;
	readonly failureKind: string;
	readonly errorMessage?: string;
	readonly retries: number;
}

const FALLBACK_REASONS: Readonly<Record<string, string>> = {
	rate_limit: "Rate limited",
	quota: "Quota used up",
	missing_auth: "No credentials",
	// Not "expired": the kind also covers a renewed login that could not be saved and a login that
	// lacks an account id the provider needs.
	relogin_required: "Sign-in needed",
	authentication: "Authentication failed",
	authorization: "Access denied",
	model_unavailable: "Model or endpoint unavailable",
	timeout: "Timed out",
	stall: "Stream stalled",
	network: "Network error",
	overloaded: "Overloaded",
	provider: "Provider error",
};

const SIGN_IN_FAILURES: ReadonlySet<string> = new Set([
	"missing_auth",
	"relogin_required",
	"authentication",
]);

/**
 * Whether a turn or step that failed with `failureKind` is one the user resolves by signing in
 * again, so every client surface offers the same sign-in remedy for the same failures.
 */
export function isSignInFailure(failureKind: string | undefined): boolean {
	return failureKind !== undefined && SIGN_IN_FAILURES.has(failureKind);
}

/**
 * `Rate limited on a/x:medium; using b/y:high for this turn`; one line shared by every client
 * surface. The retries are the step's, spent on every model it tried, so they trail the line
 * rather than belong to the model that failed. The error message is left out: the reason already names the failure, and provider
 * messages are long enough to wrap the line.
 */
export function formatModelFallbackNotice(notice: ModelFallbackNotice): string {
	const reason = Object.hasOwn(FALLBACK_REASONS, notice.failureKind)
		? FALLBACK_REASONS[notice.failureKind]
		: "Failed";
	const retries =
		notice.retries === 0
			? ""
			: ` (${notice.retries} ${notice.retries === 1 ? "retry" : "retries"} this step)`;
	return `${reason} on ${modelChoiceSpec(notice.from)}; using ${modelChoiceSpec(notice.to)} for this turn${retries}`;
}

/** A move to another account of the same provider that a failure or a sign-in forced. */
export interface AccountSwitchNotice {
	readonly stepIndex: number;
	readonly providerId: string;
	readonly model: string;
	readonly from: string;
	readonly to: string;
	readonly reason: Exclude<AccountMoveReason, "unavailable">;
	readonly responseId?: string;
}

/**
 * The notice for an `account_switch` event, or undefined for a move the router made on its own
 * because the bound account was renamed, removed or lost its credential: the user needs no
 * warning about it.
 */
export function accountSwitchNotice(
	event: SessionEventOf<"account_switch">,
): AccountSwitchNotice | undefined {
	if (event.reason === "unavailable") return undefined;

	return {
		stepIndex: event.stepIndex,
		providerId: event.providerId,
		model: event.model,
		from: event.from,
		to: event.to,
		reason: event.reason,
		...(event.responseId === undefined ? {} : { responseId: event.responseId }),
	};
}

/** `Quota used up on work · continuing on team`; one line shared by every client surface. */
export function formatAccountSwitchNotice(
	notice: Pick<AccountSwitchNotice, "from" | "to" | "reason">,
): string {
	const head =
		notice.reason === "quota"
			? `Quota used up on ${notice.from}`
			: `Sign-in needed for ${notice.from}`;
	return `${head} · continuing on ${notice.to}`;
}

/** An unsuccessful compaction: retained observations are provisional, never history. */
export type CompactionFailureNotice = {
	readonly provisional: true;
	readonly entryId?: EntryId;
	readonly summary?: CompactionSummarySnapshot;
} & (
	| { readonly outcome: "failed"; readonly errorMessage: string }
	| { readonly outcome: "aborted" }
);

/** Explicit unsuccessful outcome; retained text remains separately marked provisional. */
export function formatCompactionFailure(notice: CompactionFailureNotice): string {
	return notice.outcome === "aborted"
		? "Compaction aborted"
		: `Compaction failed: ${notice.errorMessage}`;
}

/** The retry notice for a `step_retry` event or the attach snapshot's running retry. */
export function stepRetryNotice(retry: StepRetrySnapshot): StepRetryNotice {
	return {
		stepIndex: retry.stepIndex,
		attempt: retry.attempt,
		maxRetries: retry.maxRetries,
		delayMs: retry.delayMs,
		...(retry.errorMessage === undefined ? {} : { errorMessage: retry.errorMessage }),
	};
}

/**
 * `step_retry`: show the retry notice and drop the discarded attempt's tool input in one change.
 */
export function applyStepRetry(
	state: SessionViewState,
	event: SessionEventOf<"step_retry">,
): Applied {
	const toolActivity = withoutDiscardedTools(state, event);
	const stepRetry = stepRetryNotice(event);

	return toolActivity.length === state.toolActivity.length
		? { state: { ...state, stepRetry }, changed: ["stepRetry"] }
		: { state: { ...state, stepRetry, toolActivity }, changed: ["stepRetry", "toolActivity"] };
}

/**
 * `model_fallback`: show the fallback notice and drop the discarded attempt's tool input in one
 * change. The notice shares its line with the account switch notice, so it replaces one.
 */
export function applyModelFallback(
	state: SessionViewState,
	event: SessionEventOf<"model_fallback">,
): Applied {
	const toolActivity = withoutDiscardedTools(state, event);
	const modelFallback: ModelFallbackNotice = {
		stepIndex: event.stepIndex,
		from: event.from,
		to: event.to,
		failureKind: event.failureKind,
		...(event.errorMessage === undefined ? {} : { errorMessage: event.errorMessage }),
		retries: event.retries,
	};
	const { accountSwitch, ...rest } = state;

	return {
		state: { ...rest, modelFallback, toolActivity },
		changed: [
			"modelFallback",
			...(accountSwitch === undefined ? [] : (["accountSwitch"] as const)),
			...(toolActivity === state.toolActivity ? [] : (["toolActivity"] as const)),
		],
	};
}

/**
 * `account_switch`: show the switch notice and drop the discarded attempt's tool input in one
 * change. The notice shares its line with the fallback notice, so it replaces one. A move that
 * announces nothing (see {@link accountSwitchNotice}) leaves both notices as they are.
 */
export function applyAccountSwitch(
	state: SessionViewState,
	event: SessionEventOf<"account_switch">,
): Applied {
	const toolActivity = withoutDiscardedTools(state, event);
	const accountSwitch = accountSwitchNotice(event);
	const toolChange = toolActivity === state.toolActivity ? [] : (["toolActivity"] as const);
	if (accountSwitch === undefined)
		return toolChange.length === 0
			? { state, changed: [] }
			: { state: { ...state, toolActivity }, changed: toolChange };

	const { modelFallback, ...rest } = state;
	return {
		state: { ...rest, accountSwitch, toolActivity },
		changed: [
			"accountSwitch",
			...(modelFallback === undefined ? [] : (["modelFallback"] as const)),
			...toolChange,
		],
	};
}

/**
 * `compaction_start`: the event carries no start time, so the envelope's `timestamp` (when the
 * Session emitted it) stamps it. A new compaction replaces an earlier failure.
 */
export function applyCompactionStart(
	state: SessionViewState,
	event: SessionEventOf<"compaction_start">,
	timestamp: string,
): Applied {
	const stamped = Date.parse(timestamp);
	const compaction: CompactionSnapshot = {
		reason: event.reason,
		...(event.entryId === undefined ? {} : { entryId: event.entryId }),
		startedAt: Number.isNaN(stamped) ? Date.now() : stamped,
	};

	const { compactionFailure: _replaced, ...rest } = state;
	return { state: { ...rest, compaction }, changed: ["compaction"] };
}

/** Replace an observation only for the reserved identity of the running compaction. */
export function applyCompactionSummaryUpdate(
	state: SessionViewState,
	event: SessionEventOf<"compaction_summary_update">,
): Applied {
	const compaction = state.compaction;
	if (compaction === undefined || compaction.entryId !== event.entryId)
		return { state, changed: [] };
	return {
		state: { ...state, compaction: { ...compaction, summary: event.summary } },
		changed: ["compaction"],
	};
}

/** Settle running work, capturing its provisional observation before clearing it. */
export function applyCompactionEnd(
	state: SessionViewState,
	event: SessionEventOf<"compaction_end">,
): Applied {
	const { compaction, compactionFailure: _replaced, ...rest } = state;
	if (event.outcome === "completed") return { state: rest, changed: ["compaction"] };

	const retained = {
		provisional: true as const,
		...(compaction?.entryId === undefined ? {} : { entryId: compaction.entryId }),
		...(compaction?.summary === undefined ? {} : { summary: compaction.summary }),
	};
	const compactionFailure: CompactionFailureNotice =
		event.outcome === "failed"
			? { ...retained, outcome: "failed", errorMessage: event.errorMessage }
			: { ...retained, outcome: "aborted" };
	return { state: { ...rest, compactionFailure }, changed: ["compaction"] };
}

/** `Session error: <message>`; one line shared by every client surface. */
export function formatSessionError(message: string): string {
	return `Session error: ${message}`;
}

/** `session_error`: upsert by its Session-owned id, preserving any turn-start clearing mark. */
export function applySessionError(
	state: SessionViewState,
	envelope: SessionEventEnvelope,
	event: SessionEventOf<"session_error">,
): Applied {
	// Older producers lack snapshot identity; keep their envelope identity without demoting the event.
	const id = event.id ?? `${envelope.streamId}:${envelope.sequence}`;
	const existing = state.sessionErrors.find((notice) => notice.id === id);
	const notice: SessionErrorNotice = { ...existing, id, message: event.message };
	const sessionErrors =
		existing === undefined
			? [...state.sessionErrors, notice].slice(-SESSION_ERROR_LIMIT)
			: state.sessionErrors.map((held) => (held.id === id ? notice : held));
	return { state: { ...state, sessionErrors }, changed: ["sessionErrors"] };
}

/** At `turn_start`: the errors held so far end with this turn. */
export function sessionErrorsAtTurnStart(
	errors: readonly SessionErrorNotice[],
): readonly SessionErrorNotice[] {
	if (errors.every((notice) => notice.clearsAtTurnEnd === true)) return errors;
	return errors.map((notice) => ({ ...notice, clearsAtTurnEnd: true }));
}

/** At `turn_end`: the errors held before the turn started go; later ones wait for the next turn. */
export function sessionErrorsAtTurnEnd(
	errors: readonly SessionErrorNotice[],
): readonly SessionErrorNotice[] {
	const kept = errors.filter((notice) => notice.clearsAtTurnEnd !== true);
	return kept.length === errors.length ? errors : kept;
}

function modelChoiceSpec(choice: ModelChoice): string {
	return choice.thinking === undefined ? choice.model : `${choice.model}:${choice.thinking}`;
}
