import { isExtensionModelCall, MODEL_CALL_PREFIX, type CallRecord } from "@repo/session-model";
import { transcript, type RecordedUsage } from "@repo/transcript";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;
const tokens = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

class MainUsage {
  readonly usage: Partial<Record<(typeof fields)[number], number>> = {};
  readonly models = new Set<string>();
  complete = true;
  readonly pending = new Set<string>();

  record(call: CallRecord) {
    if (
      call.kind !== "callback" ||
      !call.local.startsWith(MODEL_CALL_PREFIX) ||
      isExtensionModelCall(call.local)
    )
      return;
    if (call.status === "running") {
      this.pending.add(call.key);
      return;
    }
    if (call.status === "waiting") return;
    if (!this.pending.delete(call.key)) return;
    const step = isRecord(call.value) ? call.value.step : undefined;
    const meta = isRecord(step) && isRecord(step.meta) ? step.meta : undefined;
    const usage = meta && isRecord(meta.usage) ? meta.usage : undefined;
    if (typeof meta?.model === "string" && meta.model.trim()) this.models.add(meta.model);
    else this.complete = false;
    if (!usage) {
      this.complete = false;
      return;
    }
    // Lume normalizes an unreported count to zero. Only the original report distinguishes it.
    const reported = usage.reported;
    if (
      !isRecord(reported) ||
      !tokens(reported.input) ||
      !tokens(reported.output) ||
      reported.input !== usage.inputTokens ||
      reported.output !== usage.outputTokens
    )
      this.complete = false;
    for (const field of fields) {
      const n = usage[field];
      if (tokens(n)) this.usage[field] = (this.usage[field] ?? 0) + n;
    }
  }
}

/** Snapshot totals include private work and lose per-step coverage. Observe only runs whose
 * start we saw on the normal feed; never fetch a second history to fill in missing evidence. */
export function measuredTranscript() {
  const runs = new Map<string, MainUsage>();
  const fold: typeof transcript = {
    ...transcript,
    load(saved) {
      const state = transcript.load(saved);
      if (state) runs.clear();
      return state;
    },
    step(state, event) {
      if (event.type === "entry" && event.entry.owner === "kernel" && event.run !== undefined) {
        if (event.entry.kind === "run.start") {
          // Catch-up can project several finished runs together. Older ones stay partial.
          if (runs.size >= 32) runs.delete(runs.keys().next().value!);
          runs.set(event.run, new MainUsage());
        } else if (event.entry.kind === "run.resume") {
          // A restarted callback can reuse the interrupted request's key without its counters.
          const run = runs.get(event.run);
          if (run?.pending.size) run.complete = false;
        }
      } else if (event.type === "call") runs.get(event.call.run)?.record(event.call);
      return transcript.step(state, event);
    },
  };
  return {
    fold,
    forRun(item: string) {
      const run = runs.get(item);
      if (!run) return undefined;
      // Wrapped applies a single rate to the whole turn. Never price a model switch at one rate.
      return {
        usage: run.usage satisfies RecordedUsage,
        models: [...run.models],
        complete: run.complete && run.pending.size === 0 && run.models.size === 1,
      };
    },
  };
}
