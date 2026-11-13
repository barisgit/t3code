/**
 * Model-call assembly timing, not whole-step or tool time. Boundaries are epoch milliseconds
 * observed by the AI layer's wall clock; durationMs preserves its measured assembly duration.
 * First output includes reasoning and tool activity, not just visible answer text.
 */
export interface AiTimingSummary {
	readonly version: 1;
	readonly startedAt: number;
	readonly firstOutputAt?: number;
	readonly completedAt: number;
	readonly durationMs: number;
}

/** Checks observed boundaries without inventing missing output or recomputing elapsed time. */
export function isAiTimingSummary(value: unknown): value is AiTimingSummary {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const timing = value as Record<string, unknown>;
	if (timing.version !== 1) return false;
	const { startedAt, completedAt, durationMs, firstOutputAt } = timing;
	if (!isMilliseconds(startedAt) || !isMilliseconds(completedAt) || !isMilliseconds(durationMs))
		return false;
	return (
		completedAt >= startedAt &&
		(firstOutputAt === undefined ||
			(isMilliseconds(firstOutputAt) && firstOutputAt >= startedAt && firstOutputAt <= completedAt))
	);
}

function isMilliseconds(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
