import type { ObservedItem } from "@repo/protocol";
import type { OrchestrationV2ProviderThread, ProviderSessionId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { LumeConnection, LumeConnector } from "./connection.ts";
import { lumeProtocolError } from "./errors.ts";
import type { LumeSessionRef } from "./launch.ts";
import type { LumeRecords } from "./records.ts";
import type { LumeTools } from "./tools.ts";
import type { LumeItemContext } from "./turn.ts";
import type { LumeTurns } from "./turns.ts";

export interface LumeRegistrationContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly providerSessionId: ProviderSessionId;
  readonly initialNativeThreadId: string | null | undefined;
  readonly eventPermit: Semaphore.Semaphore;
  readonly connector: LumeConnector;
  readonly records: LumeRecords;
  readonly turns: Pick<LumeTurns, "active" | "seed">;
  readonly tools: Pick<LumeTools, "seed">;
  readonly openForm: (
    item: ObservedItem,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly closed: () => boolean;
}

/**
 * Binds the T3 thread to one lume Session and owns the connection it runs on. Registering after a
 * lost connection attaches again and reconciles T3's view from lume's snapshot.
 */
export function makeLumeRegistration(context: LumeRegistrationContext) {
  const { driver, records } = context;
  let connection: LumeConnection | undefined;
  let broken = false;

  // Orchestration persists the native thread ref but not adapter metadata, and never reads the
  // fingerprint, so the family route a resume attaches on travels there.
  const threadRef = (session: LumeSessionRef) => ({
    driver,
    nativeId: session.sessionId,
    strength: "strong" as const,
    fingerprint: session.familyRootSessionId,
  });

  /** Seeds T3's view from the attach snapshot, then delivers the events that followed it. */
  const reconcile = Effect.fn("LumeRegistration.reconcile")(function* (conn: LumeConnection) {
    const live = conn.liveState;
    context.tools.seed(live.backgroundCalls ?? []);
    yield* context.turns.seed(live);
    for (const item of conn.attachment.state.items)
      if (item.sessionId === conn.session.sessionId) yield* context.openForm(item);
    if (live.state === "busy") yield* records.updateSession("running");
    if (records.hasPendingWork()) yield* records.syncBackground();
    conn.release();
  });

  const register = Effect.fn("LumeRegistration.register")(function* (
    args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
  ) {
    if (context.closed()) return yield* lumeProtocolError("This lume session is closed");
    if (context.turns.active)
      return yield* lumeProtocolError("Cannot change lume sessions during an active turn");
    const existing = args.forceNewNativeThread ? undefined : args.existingProviderThread;
    if (
      existing &&
      (existing.driver !== driver || existing.providerInstanceId !== context.instanceId)
    )
      return yield* lumeProtocolError("This lume thread belongs to another provider instance");
    const requestedId = existing?.nativeThreadRef?.nativeId ?? context.initialNativeThreadId;
    const resume =
      requestedId === undefined || requestedId === null
        ? undefined
        : {
            sessionId: requestedId,
            familyRootSessionId: existing?.nativeThreadRef?.fingerprint ?? requestedId,
          };
    const thread = records.thread;
    if (
      connection &&
      !broken &&
      thread?.appThreadId === args.threadId &&
      (resume === undefined || resume.sessionId === connection.session.sessionId)
    )
      return thread;
    if (connection && !broken)
      return yield* lumeProtocolError("Open a new lume session to attach another thread");
    if (connection) yield* Scope.close(connection.scope, Exit.void);
    const conn = yield* context.connector.connect(args.threadId, resume);
    const createdAt = yield* DateTime.now;
    return yield* Effect.gen(function* () {
      connection = conn;
      broken = false;
      const registered: OrchestrationV2ProviderThread = existing
        ? {
            ...existing,
            providerSessionId: context.providerSessionId,
            nativeThreadRef: threadRef(conn.session),
            status: "idle",
            updatedAt: createdAt,
          }
        : {
            id: context.idAllocator.derive.providerThread({
              driver,
              providerInstanceId: context.instanceId,
              nativeThreadId: conn.session.sessionId,
            }),
            driver,
            providerInstanceId: context.instanceId,
            providerSessionId: context.providerSessionId,
            appThreadId: args.threadId,
            ownerNodeId: null,
            nativeThreadRef: threadRef(conn.session),
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
          };
      records.setThread(registered);
      records.setModel(conn.catalog?.current ?? records.session.model);
      yield* records.updateSession("ready");
      yield* records.publishSession();
      yield* context.emit({ type: "provider_thread.updated", driver, providerThread: registered });
      yield* reconcile(conn);
      return records.thread ?? registered;
    }).pipe(context.eventPermit.withPermits(1));
  });

  /** Whether `candidate` is the thread this session runs, on a live connection. */
  const valid = (candidate: OrchestrationV2ProviderThread) =>
    records.thread !== undefined &&
    connection !== undefined &&
    !broken &&
    candidate.driver === driver &&
    candidate.providerInstanceId === context.instanceId &&
    candidate.nativeThreadRef?.nativeId === connection.session.sessionId;

  return {
    get connection() {
      return connection;
    },
    register,
    valid,
    /** Marks the connection lost; false when it already was. */
    markBroken: () => {
      if (broken) return false;
      broken = true;
      return true;
    },
  };
}

export type LumeRegistration = ReturnType<typeof makeLumeRegistration>;
