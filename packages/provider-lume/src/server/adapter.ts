import type {
  ObservedItem,
  ObservedSessionEvent,
  SessionEntry,
  SessionModelsResult,
} from "@repo/protocol";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as SubscriptionRef from "effect/SubscriptionRef";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { LumeSettings } from "../settings.ts";
import { lumeSelectionContextWindow } from "./applySelection.ts";
import { makeLumeChildren } from "./children.ts";
import { makeLumeConnector } from "./connection.ts";
import { lumeInstanceEnvironment } from "./environment.ts";
import { LUME_PROVIDER, lumeProtocolError } from "./errors.ts";
import { makeLumeForms } from "./forms.ts";
import { enforceLumePolicy } from "./policy.ts";
import { lumeEntryMessage } from "./projection.ts";
import { makeLumeRecords } from "./records.ts";
import { makeLumeRegistration } from "./registration.ts";
import { makeLumeTools } from "./tools.ts";
import { makeLumeTurnItems, type LumeTurn } from "./turn.ts";
import { makeLumeTurnRunner } from "./turnRunner.ts";
import { makeLumeTurns } from "./turns.ts";

const DEFAULT_LUME_SETTINGS = Schema.decodeSync(LumeSettings)({});
// Streamed text is published at most this often; step and turn ends publish at once.
const FLUSH_DELAY = "50 millis";

export const LumeProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface LumeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: LumeSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** The latest catalog a live Session reported, which the provider snapshot publishes. */
  readonly catalog?: SubscriptionRef.SubscriptionRef<SessionModelsResult | undefined>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

type Inbox =
  | { readonly type: "event"; readonly sessionId: string; readonly event: ObservedSessionEvent }
  | {
      readonly type: "child_attached";
      readonly sessionId: string;
      readonly entries: ReadonlyArray<SessionEntry>;
    }
  | { readonly type: "flush"; readonly turn: LumeTurn }
  | { readonly type: "lost"; readonly detail: string };

export const makeLumeAdapterV2 = Effect.fn("makeLumeAdapterV2")(function* (
  options: LumeAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const spawner = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();

  const adapter = ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: LUME_PROVIDER,
    getCapabilities: Effect.fn("LumeAdapter.getCapabilities")(function () {
      return Effect.succeed(LumeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("LumeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("LumeAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) return yield* lumeProtocolError("lume is disabled");
      if (input.runtimePolicy.interactionMode === "plan")
        return yield* lumeProtocolError("lume does not support dedicated Plan mode");
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const inbox = yield* Queue.unbounded<Inbox>();
      const commands = yield* Semaphore.make(1);
      const eventPermit = yield* Semaphore.make(1);
      let closed = false;

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const context = {
        driver: LUME_PROVIDER,
        instanceId: options.instanceId,
        idAllocator,
        emit,
      };
      const connector = yield* makeLumeConnector({
        settings: options.settings,
        cwd,
        environment: options.environment,
        spawner,
        mcpSessions,
        catalog: options.catalog,
        onEvent: (sessionId, event) =>
          Queue.offerUnsafe(inbox, { type: "event", sessionId, event }),
        onChildAttached: (sessionId, entries) =>
          Queue.offerUnsafe(inbox, { type: "child_attached", sessionId, entries }),
        onLost: (detail) => Queue.offerUnsafe(inbox, { type: "lost", detail }),
      });
      const items = makeLumeTurnItems({
        ...context,
        sessionId: () => registration.connection?.session.sessionId ?? "none",
        scheduleFlush: (turn) =>
          Effect.sleep(FLUSH_DELAY).pipe(
            Effect.andThen(Queue.offer(inbox, { type: "flush", turn })),
            Effect.forkIn(scope),
            Effect.asVoid,
          ),
      });
      const turns = makeLumeTurns({
        ...context,
        items,
        thread: () => records.thread,
        wakeMessageId: (turnId) =>
          idAllocator.derive.messageFromProviderItem({
            driver: LUME_PROVIDER,
            nativeItemId: `${options.instanceId}:${registration.connection?.session.sessionId ?? "none"}:wake:${turnId}`,
          }),
        continuations: options.continuationRequests,
      });
      const forms = makeLumeForms({
        ...context,
        items,
        providerSessionId: input.providerSessionId,
      });
      const children = makeLumeChildren({
        ...context,
        items,
        observe: (childId) => {
          const conn = registration.connection;
          return conn ? connector.observeChild(conn, childId) : Effect.void;
        },
        changed: () => records.syncBackground(),
      });
      const tools = makeLumeTools({
        ...context,
        items,
        onLink: (turn, tool, childIds) =>
          registration.connection
            ? Effect.forEach(childIds, (childId) => children.start(turn, tool, childId), {
                discard: true,
              })
            : Effect.void,
      });
      const records = makeLumeRecords({
        ...context,
        session: {
          id: input.providerSessionId,
          driver: LUME_PROVIDER,
          providerInstanceId: options.instanceId,
          status: "ready",
          cwd,
          model: input.modelSelection.model,
          capabilities: LumeProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        } satisfies OrchestrationV2ProviderSession,
        pendingTasks: () => [
          ...tools.tasks(),
          ...children.running().map((child) => ({
            taskId: child.sessionId,
            kind: "subagent" as const,
            description: child.title,
            childThreadId: child.childThreadId,
          })),
        ],
        backgroundRunning: () => tools.running > 0 || children.running().length > 0,
        wakeCount: () => turns.wakeCount,
      });

      const openForm = Effect.fnUntraced(function* (item: ObservedItem) {
        const thread = records.thread;
        if (!thread) return;
        const turn = turns.active;
        const opened = yield* forms.open(item, {
          thread,
          threadId: turn?.input.threadId ?? thread.appThreadId ?? input.threadId,
          turn,
          lastTurnOrdinal: turns.lastTurn?.providerTurn.ordinal ?? 0,
        });
        if (opened) yield* records.updateSession("waiting");
      });

      const registration = makeLumeRegistration({
        ...context,
        providerSessionId: input.providerSessionId,
        initialNativeThreadId: input.initialNativeThreadId,
        eventPermit,
        connector,
        records,
        turns,
        tools,
        openForm,
        closed: () => closed,
      });
      const runner = makeLumeTurnRunner({
        ...context,
        scope,
        eventPermit,
        catalog: options.catalog,
        items,
        tools,
        turns,
        forms,
        records,
        registration,
        messageText: (message) =>
          providerMessageTextWithAttachmentPaths({
            text: message.text,
            attachments: message.attachments,
            resolveAttachmentPath: providerHost.resolveAttachmentPath,
            resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
          }),
      });

      const handleRootEvent = Effect.fnUntraced(function* (event: ObservedSessionEvent) {
        switch (event.type) {
          case "busy":
            return yield* records.updateSession("running");
          case "waiting":
            return yield* records.updateSession("waiting");
          case "idle":
            return yield* records.updateSession(forms.size > 0 ? "waiting" : "ready");
          case "pending_inputs_changed":
            return yield* turns.onPendingInputs(event.inputs);
          case "turn_lifecycle":
            return yield* turns.onLifecycle(event.lifecycle);
          case "followup_delivered": {
            const turn = turns.active;
            if (event.turnId !== undefined && turn?.inputId !== undefined)
              if (event.inputIds?.includes(turn.inputId)) yield* turns.bind(turn, event.turnId);
            for (const inputId of event.inputIds ?? [])
              yield* runner.completeSteer(inputId, "completed");
            return;
          }
          case "turn_failure_detail":
            return runner.noteFailureDetail(event.turnId, event.detail);
          case "entries_committed": {
            const entry = event.entry;
            if (entry.kind !== "message" || entry.pendingEntryId === undefined) return;
            const inputId = turns.inputFor(entry.pendingEntryId);
            if (inputId !== undefined) yield* runner.completeSteer(inputId, "completed");
            return;
          }
          case "call_background":
            tools.callStarted(event);
            return yield* records.syncBackground();
          case "call_end":
            if (yield* tools.callEnded(event)) yield* records.syncBackground();
            return;
          case "item_opened":
            return yield* openForm(event.item);
          case "item_closed":
            if (yield* forms.close(event.outcome.itemId, event.outcome.state === "answered"))
              if (forms.size === 0 && records.session.status === "waiting")
                yield* records.updateSession(turns.active ? "running" : "ready");
            return;
        }
        const routed = turns.route(event);
        if (routed) yield* runner.handleTurnEvent(routed.turn, routed.turnId, event);
      });

      /** A lost connection ends what T3 shows; lume keeps running it, and a reconnect reads it back. */
      const fail = Effect.fn("LumeAdapterV2.fail")(function* (detail: string) {
        if (closed || !registration.markBroken()) return;
        turns.clearWakes();
        yield* tools.lose();
        yield* forms.expire();
        yield* children.cancelRunning();
        yield* records.syncBackground();
        const turn = turns.active;
        if (turn)
          return yield* runner.finish(
            turn,
            { status: "failed", message: detail, failureClass: "provider_error" },
            "broken",
          );
        yield* records.updateThread({ status: "error" });
        yield* records.updateSession("error", detail);
      });

      yield* Stream.fromQueue(inbox).pipe(
        Stream.runForEach((entry) =>
          Effect.gen(function* () {
            if (closed) return;
            if (entry.type === "lost") return yield* fail(entry.detail);
            if (entry.type === "flush") {
              entry.turn.flushScheduled = false;
              if (turns.active === entry.turn) yield* items.flushParts(entry.turn);
              return;
            }
            const child = children.get(entry.sessionId);
            if (entry.type === "child_attached") {
              if (child)
                for (const childEntry of entry.entries) yield* children.record(child, childEntry);
              return;
            }
            if (child) return yield* children.apply(child, entry.event);
            if (entry.sessionId === registration.connection?.session.sessionId)
              yield* handleRootEvent(entry.event);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Skipped a lume event T3 Code could not project", cause),
            ),
            eventPermit.withPermits(1),
          ),
        ),
        Effect.forkIn(scope),
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const turn = turns.active;
          if (turn) yield* runner.finish(turn, { status: "cancelled" }, "broken");
          yield* children.cancelRunning();
          closed = true;
          yield* Queue.shutdown(inbox);
          yield* Queue.shutdown(events);
        }).pipe(eventPermit.withPermits(1)),
      );

      const snapshot = Effect.fn("LumeAdapterV2.snapshot")(function* (
        current: OrchestrationV2ProviderThread,
      ) {
        const conn = registration.connection;
        if (!conn) return yield* lumeProtocolError("This lume thread is not attached");
        const threadId = current.appThreadId ?? input.threadId;
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        for (const { entry } of conn.attachment.state.transcript) {
          const message = lumeEntryMessage(entry);
          if (!message) continue;
          const createdAt = DateTime.makeUnsafe(entry.timestamp);
          messages.push({
            id: idAllocator.derive.messageFromProviderItem({
              driver: LUME_PROVIDER,
              nativeItemId: `${options.instanceId}:${conn.session.sessionId}:entry:${entry.id}`,
            }),
            threadId,
            runId: null,
            nodeId: null,
            role: message.role,
            text: message.text,
            attachments: [],
            streaming: false,
            createdBy: message.role === "assistant" ? "agent" : "user",
            creationSource: "provider",
            createdAt,
            updatedAt: createdAt,
          });
        }
        return {
          providerThread: current,
          providerTurns: [],
          messages,
          runtimeRequests: forms.requests(),
        } satisfies ProviderAdapter.ProviderAdapterV2ThreadSnapshot;
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: LUME_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return records.session;
        },
        events: Stream.fromQueue(events),
        // A held wake, a background call or a running executor child keeps the session.
        hasPendingBackgroundWork: Effect.sync(records.hasPendingWork),
        getModelContextWindow: (selection) =>
          lumeSelectionContextWindow(registration.connection, selection),
        ensureThread: (args) =>
          registration.register(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: LUME_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          registration
            .register({
              threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
              modelSelection: args.modelSelection ?? input.modelSelection,
              runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
              existingProviderThread: args.providerThread,
            })
            .pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver: LUME_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    providerThreadId: args.providerThread.id,
                    cause,
                  }),
              ),
            ),
        startTurn: (args) =>
          runner.start(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: LUME_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: (args) =>
          runner.steer(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver: LUME_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  providerTurnId: args.providerTurnId,
                  cause,
                }),
            ),
          ),
        interruptTurn: (args) =>
          runner.interrupt(args).pipe(
            commands.withPermits(1),
            Effect.flatMap((turn) => (turn ? Deferred.await(turn.done) : Effect.void)),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: LUME_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  providerTurnId: args.providerTurnId,
                  cause,
                }),
            ),
          ),
        respondToRuntimeRequest: (args) =>
          (registration.connection
            ? forms.respond(
                registration.connection.client.items(registration.connection.session.sessionId),
                args,
              )
            : lumeProtocolError("This lume question is no longer open")
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: LUME_PROVIDER,
                  requestId: args.requestId,
                  cause,
                }),
            ),
          ),
        rollbackThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: LUME_PROVIDER,
              providerThreadId: args.providerThread.id,
              checkpointId: args.target.checkpointId,
              cause: "lume does not support conversation rollback in T3 Code.",
            }),
          ),
        readThreadSnapshot: (args) =>
          (registration.valid(args.providerThread)
            ? snapshot(args.providerThread)
            : lumeProtocolError("Snapshot requested for a different lume thread")
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: LUME_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        forkThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: LUME_PROVIDER,
              providerThreadId: args.sourceProviderThread.id,
              cause: "lume does not support native forks in T3 Code.",
            }),
          ),
      };
      return runtime;
    }),
  });
  return enforceLumePolicy(adapter);
});

export type LumeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const LumeAdapterV2Driver: ProviderAdapterDriver<LumeSettings, LumeAdapterV2DriverEnv> = {
  driverKind: LUME_PROVIDER,
  configSchema: LumeSettings,
  defaultConfig: (): LumeSettings => DEFAULT_LUME_SETTINGS,
  create: Effect.fn("LumeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<LumeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      return yield* makeLumeAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* lumeInstanceEnvironment(input.environment, hostEnvironment),
        continuationRequests,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: LUME_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create the lume adapter.",
              cause,
            }),
        ),
      ),
  ),
};
