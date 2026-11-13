import type { ObservedSessionEvent, SessionEventEnvelope } from "@repo/protocol";
import type { ClientHooks } from "./contracts";

/**
 * Call the hooks for one applied event: `onSessionEvent` first, then the hook for its kind.
 * Hooks are observational: a throw skips the remaining hooks, never state application.
 */
export function emitHooks(
	hooks: ClientHooks | undefined,
	sessionId: string,
	envelope: SessionEventEnvelope,
): void {
	if (hooks === undefined) return;

	try {
		hooks.onSessionEvent?.(sessionId, envelope);
		emitEventHook(hooks, sessionId, envelope.event);
	} catch {
		// swallow: hook failures never affect state application
	}
}

/** Calls each listener with the applied event; one that throws never disrupts the others or the fold. */
export function notifyListeners(
	listeners: Iterable<(envelope: SessionEventEnvelope) => void>,
	envelope: SessionEventEnvelope,
): void {
	for (const listener of listeners) {
		try {
			listener(envelope);
		} catch {
			// Observational callbacks never disrupt ordered event application.
		}
	}
}

function emitEventHook(hooks: ClientHooks, sessionId: string, event: ObservedSessionEvent): void {
	switch (event.type) {
		case "turn_start":
			hooks.onTurnStart?.(sessionId, event.model);
			return;
		case "turn_end":
			hooks.onTurnEnd?.(sessionId, event);
			return;
		case "step_start":
			hooks.onStepStart?.(sessionId, event.stepIndex);
			return;
		case "step_end":
			hooks.onStepEnd?.(sessionId, event);
			return;
		case "tool_start":
			hooks.onToolStart?.(sessionId, event);
			return;
		case "tool_end":
			hooks.onToolEnd?.(sessionId, event);
			return;
		case "entries_committed":
			hooks.onEntryCommitted?.(sessionId, event);
			return;
		case "session_start":
			hooks.onSessionStart?.(sessionId);
			return;
		case "session_shutdown":
			hooks.onSessionShutdown?.(sessionId);
			return;

		// No kind-specific hook: these reach callers only through `onSessionEvent`.
		case "turn_lifecycle":
		case "needs_you":
		case "busy":
		case "waiting":
		case "idle":
		case "session_error":
		case "config_updated":
		case "input_queued":
		case "input_preparing":
		case "followup_delivered":
		case "queue_cleared":
		case "pending_inputs_changed":
		case "turn_failure_detail":
		case "steering_injected":
		case "context_transformed":
		case "assistant_text_update":
		case "assistant_reasoning_update":
		case "assistant_text_append":
		case "assistant_reasoning_append":
		case "tool_admitted":
		case "tool_retired":
		case "tool_input_start":
		case "tool_input_update":
		case "tool_input_append":
		case "tool_input_end":
		case "tool_link":
		case "tool_media_delivery":
		case "tool_forms":
		case "tool_update":
		case "step_retry":
		case "model_fallback":
		case "account_switch":
		case "compaction_summary_update":
		case "compaction_start":
		case "compaction_end":
		case "call_background":
		case "call_progress":
		case "call_end":
		case "ui.surface.updated":
		case "ui.surface.closed":
		case "ui.request":
		case "ui.request.resolved":
		case "item_opened":
		case "item_changed":
		case "item_closed":
		case "items_tree_changed":
		case "unknown":
			return;
	}
}
