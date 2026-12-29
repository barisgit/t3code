import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { LumeItemContext } from "./turn.ts";

export interface LumeRecordsContext extends Pick<LumeItemContext, "driver" | "emit"> {
  readonly session: OrchestrationV2ProviderSession;
  /** Whether released Calls of ended turns still run, which keeps their T3 runs open. */
  readonly pendingBackgroundWork: () => boolean;
  /** The Session's Calls that run on in the background, as the thread lists them. */
  readonly pendingBackgroundTasks: () => ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
}

/**
 * The provider session and thread T3 shows for one lume Session. Every helper runs for view
 * changes, so they stay untraced.
 */
export function makeLumeRecords(context: LumeRecordsContext) {
  const { driver, emit } = context;
  let session = context.session;
  let thread: OrchestrationV2ProviderThread | undefined;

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
    thread = {
      ...thread,
      ...patch,
      pendingBackgroundTasks: context.pendingBackgroundTasks(),
      updatedAt: yield* DateTime.now,
    };
    yield* emit({
      type: "provider_thread.updated",
      driver,
      providerThread: thread,
      pendingBackgroundWork: context.pendingBackgroundWork(),
    });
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
    publishSession,
    updateSession,
    updateThread,
    pendingBackgroundWork: context.pendingBackgroundWork,
  };
}

export type LumeRecords = ReturnType<typeof makeLumeRecords>;
