import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { LumeSettings } from "../settings.ts";
import {
  type LumeConnector,
  type LumeLink,
  lumeStdioConnector,
  makeLumeLink,
} from "./connection.ts";
import { LUME_PROVIDER, lumeProtocolError } from "./errors.ts";
import { enforceLumePolicy } from "./policy.ts";
import { lumeInputText } from "./projection.ts";
import { makeLumeRecords } from "./records.ts";
import { makeLumeRegistration } from "./registration.ts";
import { makeLumeStdio } from "./stdio.ts";
import { makeLumeTurnItems } from "./turn.ts";
import { makeLumeTurnRunner } from "./turnRunner.ts";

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
    streamsToolOutput: false,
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
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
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
  /** Opens a connected Client for each link attempt; by default over a started `lu` stdio entry. */
  readonly connector?: LumeConnector;
}

type Inbox = { readonly type: "change" } | { readonly type: "lost"; readonly detail: string };

export const makeLumeAdapterV2 = Effect.fn("makeLumeAdapterV2")(function* (
  options: LumeAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

  // One link serves every thread of this instance; it starts lume at the first thread, not here.
  const stdio = options.connector
    ? undefined
    : yield* makeLumeStdio({
        command: options.settings.commandPath || "lu",
        args: options.settings.commandArgs,
        cwd: providerHost.paths.cwd,
        env: options.environment,
      });
  const connector = options.connector ?? lumeStdioConnector(stdio!.open);
  let link: LumeLink | undefined;
  const lumeLink = () => (link ??= makeLumeLink(connector, () => stdio?.diagnostic() ?? ""));
  yield* Effect.addFinalizer(() =>
    link === undefined ? Effect.void : Effect.promise(() => link!.close()),
  );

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
      const shared = lumeLink();
      let closed = false;
      // A change is read from the latest view, so one queued change covers every later one.
      let changeQueued = false;

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const context = {
        driver: LUME_PROVIDER,
        instanceId: options.instanceId,
        idAllocator,
        emit,
      };
      const items = makeLumeTurnItems({
        ...context,
        sessionId: () => registration.attachment?.sessionId ?? "none",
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
      });
      const registration = makeLumeRegistration({
        ...context,
        providerSessionId: input.providerSessionId,
        initialNativeThreadId: input.initialNativeThreadId,
        cwd,
        eventPermit,
        link: shared,
        mcp: mcpSessions.read,
        records,
        turnActive: () => runner.active !== undefined,
        onChange: () => {
          if (changeQueued || closed) return;
          changeQueued = true;
          Queue.offerUnsafe(inbox, { type: "change" });
        },
        closed: () => closed,
      });
      const runner = makeLumeTurnRunner({
        ...context,
        scope,
        eventPermit,
        items,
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

      // A link waiting out a retry resumes the watch on its own; only a refused one ends the turn.
      const offLink = shared.link.link.subscribe(() => {
        const state = shared.link.link.view;
        if (state.state === "failed" && !closed)
          Queue.offerUnsafe(inbox, { type: "lost", detail: state.failure.message });
      });

      const fail = Effect.fn("LumeAdapterV2.fail")(function* (detail: string) {
        const turn = runner.active;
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
            if (entry.type === "lost")
              return yield* fail(`lume connection failed: ${entry.detail}`);
            changeQueued = false;
            const watch = registration.attachment?.watch;
            if (!watch) return;
            const feed = watch.feed.view;
            if (feed.state === "failed")
              return yield* fail(`lume stopped showing this session: ${feed.error.message}`);
            yield* runner.project(watch.view);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Skipped a lume change T3 Code could not project", cause),
            ),
            eventPermit.withPermits(1),
          ),
        ),
        Effect.forkIn(scope),
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const turn = runner.active;
          if (turn) yield* runner.finish(turn, { status: "cancelled" }, "broken");
          closed = true;
          offLink();
          yield* registration.close();
          yield* Queue.shutdown(inbox);
          yield* Queue.shutdown(events);
        }).pipe(eventPermit.withPermits(1)),
      );

      const snapshot = Effect.fn("LumeAdapterV2.snapshot")(function* (
        current: OrchestrationV2ProviderThread,
      ) {
        const attachment = registration.attachment;
        if (!attachment) return yield* lumeProtocolError("This lume thread is not attached");
        const threadId = current.appThreadId ?? input.threadId;
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        const message = (
          nativeItemId: string,
          role: "user" | "assistant",
          text: string,
          at: string | undefined,
        ) => {
          if (text === "") return;
          const createdAt = at === undefined ? now : DateTime.makeUnsafe(at);
          messages.push({
            id: idAllocator.derive.messageFromProviderItem({
              driver: LUME_PROVIDER,
              nativeItemId: `${options.instanceId}:${attachment.sessionId}:${nativeItemId}`,
            }),
            threadId,
            runId: null,
            nodeId: null,
            role,
            text,
            attachments: [],
            streaming: false,
            createdBy: role === "assistant" ? "agent" : "user",
            creationSource: "provider",
            createdAt,
            updatedAt: createdAt,
          });
        };
        for (const turn of attachment.watch.view.turns) {
          if (turn.kind !== "input") continue;
          message(`input:${turn.item}`, "user", lumeInputText(turn.input), turn.startedAt);
          const reply = [...turn.parts].flatMap((part) =>
            part.kind === "text" ? [part.text] : [],
          );
          message(`reply:${turn.item}`, "assistant", reply.join(""), turn.endedAt);
        }
        return {
          providerThread: current,
          providerTurns: [],
          messages,
          runtimeRequests: [],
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
        // Questions and approvals (waits answered with `complete`) are not ported.
        respondToRuntimeRequest: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: LUME_PROVIDER,
              requestId: args.requestId,
              cause: lumeProtocolError("This lume question is no longer open"),
            }),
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
