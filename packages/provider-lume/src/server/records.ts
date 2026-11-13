import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  ProviderTurnId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { LumeItemContext } from "./turn.ts";

export interface LumeRecordsContext extends Pick<LumeItemContext, "driver" | "emit"> {
  readonly session: OrchestrationV2ProviderSession;
  readonly pendingTasks: () => NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>;
  /** Background calls or executor children lume still runs. */
  readonly backgroundRunning: () => boolean;
  readonly wakeCount: () => number;
}

/**
 * The provider session and thread T3 shows for one lume Session, and the background work that
 * keeps them: a held wake, a background call or a running executor child. Every helper runs for
 * streamed frames, so they stay untraced.
 */
export function makeLumeRecords(context: LumeRecordsContext) {
  const { driver, emit } = context;
  let session = context.session;
  let thread: OrchestrationV2ProviderThread | undefined;
  const backgroundTurns = new Set<ProviderTurnId>();
  const hasPendingWork = () => context.wakeCount() > 0 || context.backgroundRunning();

  const publishSession = () =>
    emit({ type: "provider_session.updated", driver, providerSession: session });

  const updateSession = Effect.fnUntraced(function* (
    status: OrchestrationV2ProviderSession["status"],
    lastError: string | null = null,
  ) {
    if (session.status === status && session.lastError === lastError) return;
    session = {
      ...session,
      status,
      lastError: lastError === null ? null : makeProviderFailure({ message: lastError }).message,
      updatedAt: yield* DateTime.now,
    };
    yield* publishSession();
  });

  const updateThread = Effect.fnUntraced(function* (patch: Partial<OrchestrationV2ProviderThread>) {
    if (!thread) return;
    thread = { ...thread, ...patch, updatedAt: yield* DateTime.now };
    yield* emit({
      type: "provider_thread.updated",
      driver,
      providerThread: thread,
      pendingBackgroundWork: hasPendingWork(),
    });
  });

  /** Publishes the live background tasks, and releases the turns they held once none runs. */
  const syncBackground = Effect.fnUntraced(function* () {
    yield* updateThread({ pendingBackgroundTasks: context.pendingTasks() });
    if (context.backgroundRunning()) return;
    for (const providerTurnId of backgroundTurns)
      yield* emit({ type: "background_work.updated", driver, providerTurnId, pending: false });
    backgroundTurns.clear();
  });

  /** Keeps an ended turn pending while background work it started still runs. */
  const holdTurn = Effect.fnUntraced(function* (providerTurnId: ProviderTurnId) {
    if (!context.backgroundRunning()) return;
    backgroundTurns.add(providerTurnId);
    yield* emit({ type: "background_work.updated", driver, providerTurnId, pending: true });
  });

  return {
    get session() {
      return session;
    },
    get thread() {
      return thread;
    },
    setModel: (model: OrchestrationV2ProviderSession["model"]) => {
      session = { ...session, model };
    },
    setThread: (next: OrchestrationV2ProviderThread) => {
      thread = next;
    },
    hasPendingWork,
    publishSession,
    updateSession,
    updateThread,
    syncBackground,
    holdTurn,
  };
}

export type LumeRecords = ReturnType<typeof makeLumeRecords>;
