import { completeTranscript } from "@repo/session-client";
import type { AgentSession } from "@repo/session-model";
import { transcript, transcriptView } from "@repo/transcript";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ProviderSelectionRefusedError } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { joinContext } from "@t3tools/provider-core/server/runtimeInstructions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { LumeSettings } from "../settings.ts";
import { type LumeConnection, type LumeConnector, makeLumeConnection } from "./connection.ts";
import { errorText, LUME_PROVIDER, lumeCall, lumeProtocolError } from "./errors.ts";
import { lumeMessage } from "./message.ts";
import { enforceLumePolicy } from "./policy.ts";
import { lumeConversation } from "./projection.ts";
import { makeLumeBackground, stopLumeTask } from "./background.ts";
import { makeLumeCallOutput } from "./callOutput.ts";
import { makeLumeChildren } from "./children.ts";
import { makeLumeRecords } from "./records.ts";
import {
  isLumeRefusal,
  isLumeSessionGone,
  type LumeAttachment,
  makeLumeRegistration,
} from "./registration.ts";
import { lumeContextWindow, lumeSelect, lumeSelectSince, type LumeShown } from "./selection.ts";
import { INHERIT, LUME_AUTO } from "../modelSelection.ts";
import { pickerFacts, watchLumeSelection } from "./liveSelection.ts";
import {
  lumeCompactFocus,
  lumeSkillCommand,
  lumeSkillContext,
  lumeSkillPrompt,
  readLumeSkills,
  readProjectSkills,
} from "./slashCommands.ts";
import { makeLumeTurnItems } from "./turn.ts";
import { type LumeContinuations, makeLumeTurnRunner } from "./turnRunner.ts";
import { makeLumeWaits } from "./waits.ts";

/**
 * Marks what `event` shows on a run `isCut` names as the session's own, for T3 to store it. So is
 * the thread's state until a turn started, when no run consumes events yet.
 */
const sessionScopedWhere = (
  isCut: (runId: RunId | null) => boolean,
  consumed: boolean,
  event: ProviderAdapter.ProviderAdapterEvent,
): ProviderAdapter.ProviderAdapterEvent => {
  switch (event.type) {
    case "provider_thread.updated":
      return consumed ? event : { ...event, sessionScoped: true };
    case "node.updated":
      return isCut(event.node.runId) ? { ...event, sessionScoped: true } : event;
    case "message.updated":
      return isCut(event.message.runId) ? { ...event, sessionScoped: true } : event;
    case "turn_item.updated":
      return isCut(event.turnItem.runId) ? { ...event, sessionScoped: true } : event;
    case "subagent.updated":
      return isCut(event.subagent.runId) ? { ...event, sessionScoped: true } : event;
    default:
      return event;
  }
};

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
    supportsNativeResume: true,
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
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
    canStopCommands: true,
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
  /** Opens a connected Client for each link attempt; by default over a started `lu` stdio entry. */
  readonly connector?: LumeConnector;
  /** The instance's connection, when something besides the adapter uses it too. */
  readonly connection?: LumeConnection;
  /** Where runs T3 did not send are offered as continuations of their thread. */
  readonly continuationRequests?: LumeContinuations;
}

/** How long a thread's load waits to learn its model's context window. */
const WINDOW_TIMEOUT = "5 seconds";

type Inbox =
  | { readonly type: "change" }
  | { readonly type: "open" }
  | { readonly type: "lost"; readonly detail: string };

export const makeLumeAdapterV2 = Effect.fn("makeLumeAdapterV2")(function* (
  options: LumeAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const connection = options.connection ?? (yield* makeLumeConnection(options));
  const { link: lumeLink, client: lumeClient } = connection;
  const catalogue = () => SubscriptionRef.getUnsafe(connection.listed).catalog;

  const adapter = ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: LUME_PROVIDER,
    workOutlivesServer: true,
    getCapabilities: Effect.fn("LumeAdapter.getCapabilities")(function () {
      return Effect.succeed(LumeProviderCapabilitiesV2);
    }),
    previewSelection: Effect.fn("LumeAdapter.previewSelection")((draft) =>
      lumeCall("roles.catalogue", async () => {
        const client = await lumeClient();
        const edit = lumeSelect(draft);
        const { preview } = await client.roles.catalogue({ preview: edit });
        if (!preview) throw new Error("This host cannot preview an opening selection.");
        return pickerFacts(
          options.instanceId,
          preview,
          edit.model === undefined,
          edit.thinking === undefined,
          true,
        );
      }),
    ),
    watchSelection: (id) => watchLumeSelection(lumeLink(), options.instanceId, id),
    editSelection: Effect.fn("LumeAdapter.editSelection")((session, field, value) =>
      lumeCall("sessions.select", async () => {
        const client = await lumeClient();
        const handle = await client.sessions.get(session);
        try {
          const auto =
            (field === "model" && value === LUME_AUTO) ||
            (field === "thinking" && value === INHERIT);
          await client.sessions.select(
            auto ? { session, auto: field } : { session, [field]: value },
          );
        } finally {
          await handle.close();
        }
      }),
    ),
    planSelectionTransition: Effect.fn("LumeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("LumeAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      if (!options.settings.enabled) return yield* lumeProtocolError("lume is disabled");
      if (input.runtimePolicy.interactionMode === "plan")
        return yield* lumeProtocolError("lume does not support dedicated Plan mode");
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      const inbox = yield* Queue.unbounded<Inbox>();
      const commands = yield* Semaphore.make(1);
      const eventPermit = yield* Semaphore.make(1);
      const shared = lumeLink();
      let closed = false;
      // A change is read from the latest view, so one queued change covers every later one.
      let changeQueued = false;
      // The attached Session whose watch caught up once.
      let caughtUp: LumeAttachment | undefined;
      let nativeSessionGone = false;
      /** The Session last offered picks, and what the next ones differ from when it took none. */
      let offered: { readonly to: LumeAttachment; readonly before?: ModelSelection } | undefined;
      /** What the Session showed it runs since the last send, which a client may repeat back. */
      let shown: ReadonlyArray<LumeShown> = [];
      const refreshCatalog = () =>
        lumeCall("catalog.client", shared.client).pipe(
          Effect.flatMap((client) => connection.readCatalog(client, true)),
          Effect.ignore,
          Effect.forkIn(scope),
        );

      /**
       * T3 asks for the window right after a thread loads and cannot wait for the answer, so what
       * it is read from is fetched first: the catalogue, and the model the Session runs.
       */
      const readWindow = Effect.gen(function* () {
        yield* lumeCall("catalog.client", shared.client).pipe(
          Effect.flatMap((client) => connection.readCatalog(client)),
        );
        const session = yield* lumeCall("sessions.open", registration.session);
        const running = yield* lumeCall("session.running", () => session.running());
        if (running) records.setModel(running.model);
      }).pipe(Effect.timeoutOption(WINDOW_TIMEOUT), Effect.ignore);
      /** The model the Session runs next, as far as T3 read it. */
      const sessionModel = () =>
        registration.attachment?.watch.view.selected?.model ?? records.session.model ?? undefined;

      /** Runs T3 ended before this session: no T3 run consumes what is shown on them. */
      const cutRuns = new Set<RunId>();
      const isCut = (runId: RunId | null) => runId !== null && cutRuns.has(runId);
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, sessionScopedWhere(isCut, runner.hasConsumer, event)).pipe(
          Effect.asVoid,
        );
      const context = {
        driver: LUME_PROVIDER,
        instanceId: options.instanceId,
        idAllocator,
        emit,
      };
      const sessionId = () => registration.attachment?.sessionId ?? "none";
      const output = makeLumeCallOutput({
        ...context,
        scope,
        withSession: async (id, read) => {
          if (id === registration.attachment?.sessionId) return read(await registration.session());
          const observer = await (await shared.client()).sessions.observe(id);
          try {
            return await read(observer);
          } finally {
            await observer.close();
          }
        },
      });
      const items = makeLumeTurnItems({
        ...context,
        output,
        sessionId,
        threadOf: (id) => children.threadOf(id),
        showChildren: (turn, part) => children.show(turn, part),
        wait: (turn, part) =>
          waits.apply(part, { threadId: records.thread?.appThreadId ?? turn.input.threadId, turn }),
      });
      const background = makeLumeBackground();
      const onChange = () => {
        if (changeQueued || closed) return;
        changeQueued = true;
        Queue.offerUnsafe(inbox, { type: "change" });
      };
      const waits = makeLumeWaits({
        ...context,
        sessionId,
        items,
        link: shared,
        providerSessionId: input.providerSessionId,
        thread: () => records.thread,
      });
      const children = makeLumeChildren({
        ...context,
        items,
        output,
        link: shared,
        scope,
        waits,
        threadId: () => records.thread?.appThreadId ?? input.threadId,
        sessionId,
        isCut,
        onChange,
        settled: () => records.updateThread({}),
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
        pendingBackgroundWork: () => runner.pendingBackgroundWork || children.running,
        pendingBackgroundTasks: () => background.tasks,
      });
      const registration = makeLumeRegistration({
        ...context,
        providerSessionId: input.providerSessionId,
        initialNativeThreadId: input.initialNativeThreadId,
        cwd,
        environment: options.environment,
        eventPermit,
        link: shared,
        // The thread's tools are another provider's while the thread is on that one.
        mcp: (threadId) =>
          mcpSessions
            .read(threadId)
            .pipe(
              Effect.map((mcp) =>
                mcp?.providerInstanceId === options.instanceId ? mcp : undefined,
              ),
            ),
        records,
        turnActive: () => runner.active !== undefined,
        onChange,
        onReplace: Effect.gen(function* () {
          shown = [];
          yield* waits.expire();
          yield* runner.reset();
          yield* children.detach();
          output.clear();
        }),
        closed: () => closed,
      });
      /**
       * The picks a turn brings: the whole draft for the Session it opens, afterwards only what
       * the user picked since the last send.
       */
      const picksOf = Effect.fnUntraced(function* (
        attachment: LumeAttachment,
        session: AgentSession,
        {
          modelSelection,
          previousSelection,
        }: Pick<ProviderAdapter.ProviderAdapterTurnInput, "modelSelection" | "previousSelection">,
      ) {
        const last = offered?.to === attachment ? offered : undefined;
        if (attachment.fresh && last === undefined) return lumeSelect(modelSelection);
        const before = last?.before ?? previousSelection;
        if (before === undefined) return {};
        const running = yield* lumeCall("session.running", () => session.running());
        return lumeSelectSince(modelSelection, before, running ? [...shown, running] : shown);
      });
      const runner = makeLumeTurnRunner({
        ...context,
        scope,
        threadId: input.threadId,
        waits,
        background,
        continuations: options.continuationRequests,
        wakeMessageId: (wake) =>
          idAllocator.derive.messageFromProviderItem({
            driver: LUME_PROVIDER,
            nativeItemId: `${options.instanceId}:${registration.attachment?.sessionId ?? "none"}:wake:${wake}`,
          }),
        eventPermit,
        items,
        cutRuns,
        records,
        registration,
        contextWindow: (model) => lumeContextWindow(catalogue(), model),
        select: Effect.fnUntraced(function* (turnInput) {
          const attachment = registration.attachment;
          if (!attachment) return yield* lumeProtocolError("This lume thread is not attached");
          const { client, session } = yield* lumeCall("sessions.open", registration.opened);
          const edits = yield* picksOf(attachment, session, turnInput);
          if (Object.keys(edits).length > 0) {
            yield* lumeCall("sessions.select", () =>
              client.sessions.select({ session: attachment.sessionId, ...edits }),
            ).pipe(
              Effect.mapError((error) => {
                // A refused pick is not offered again; a draft lost on the way is.
                if (isLumeRefusal(error)) {
                  offered = { to: attachment, before: turnInput.modelSelection };
                  return new ProviderSelectionRefusedError({
                    reason: errorText(error.payload, error.detail),
                  });
                }
                if (attachment.fresh)
                  offered = {
                    to: attachment,
                    before: { instanceId: options.instanceId, model: LUME_AUTO },
                  };
                return error;
              }),
            );
          }
          offered = { to: attachment };
          shown = [];
          return (
            (yield* lumeCall("session.running", () => session.running()))?.model ??
            attachment.watch.view.selected?.model
          );
        }),
        refusedAfterSelect: ({ modelSelection }) => {
          if (offered !== undefined) offered = { ...offered, before: modelSelection };
        },
        takesContext: Effect.gen(function* () {
          const { client } = yield* lumeCall("sessions.open", registration.opened);
          // Asked on its own: a message must not wait for the whole catalogue.
          return yield* lumeCall("extensions.describe", () => client.extensions.describe()).pipe(
            Effect.map(({ promptContext }) => promptContext === true),
            Effect.orElseSucceed(() => false),
          );
        }),
        message: Effect.fnUntraced(function* (message, send, added, inlineContextLength = 0) {
          const beside = "context" in added;
          const { context, prompt } =
            beside && message.separated !== undefined
              ? message.separated
              : {
                  context: message.text.slice(0, inlineContextLength),
                  prompt: message.text.slice(inlineContextLength),
                };
          const skill = lumeSkillCommand(prompt);
          if (skill !== undefined) {
            // A host that cannot list them leaves it to the agent to find the skill.
            const known = yield* lumeCall("skill.list", async () =>
              readLumeSkills((await registration.opened()).client, sessionId()),
            ).pipe(Effect.option);
            if (known._tag === "Some" && !known.value.includes(skill.name))
              return yield* new ProviderSelectionRefusedError({
                reason: `lume has no skill ${skill.name} for this thread's project and role.`,
              });
          }
          return yield* lumeMessage({
            session: sessionId(),
            send,
            ...(beside
              ? {
                  text: prompt,
                  added: {
                    context: joinContext(
                      added.context,
                      context,
                      skill === undefined ? "" : lumeSkillContext(skill.name),
                    ),
                  },
                }
              : {
                  text: `${context}${skill === undefined ? prompt : lumeSkillPrompt(skill)}`,
                  added,
                }),
            attachments: message.attachments,
            providerHost,
            fileSystem,
          });
        }),
      });

      // A link waiting out a retry resumes the watch on its own; only a refused one ends the turn.
      // A link that opens on a new Client gets the MCP servers for the Session again.
      const offLink = shared.link.link.subscribe(() => {
        const state = shared.link.link.view;
        if (closed) return;
        if (state.state === "failed")
          Queue.offerUnsafe(inbox, { type: "lost", detail: state.failure.message });
        if (state.state === "open") Queue.offerUnsafe(inbox, { type: "open" });
      });

      const fail = Effect.fn("LumeAdapterV2.fail")(function* (detail: string) {
        yield* waits.expire();
        yield* runner.abandon();
        yield* children.detach();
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

      // Reattaching waits on lume outside the projection permit, so projecting and detaching go
      // on meanwhile; the next open or the close cancels it.
      let reattaching: Fiber.Fiber<void> | undefined;
      const reattach = Effect.gen(function* () {
        if (closed) return;
        if (reattaching) yield* Fiber.interrupt(reattaching);
        reattaching = yield* registration.reattach().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not attach the lume Session on its new Client", cause),
          ),
          Effect.forkIn(scope),
        );
      });

      yield* Stream.fromQueue(inbox).pipe(
        Stream.runForEach((entry) =>
          entry.type === "open"
            ? Effect.andThen(reattach, output.refresh)
            : Effect.gen(function* () {
                if (closed) return;
                if (entry.type === "lost")
                  return yield* fail(`lume connection failed: ${entry.detail}`);
                changeQueued = false;
                const attachment = registration.attachment;
                if (!attachment) return;
                const { watch } = attachment;
                const feed = watch.feed.view;
                if (feed.state === "failed")
                  return yield* fail(`lume stopped showing this session: ${feed.error.message}`);
                // The first projection is of the caught-up history, which tells old runs from new.
                if (feed.state !== "live" && caughtUp !== attachment) return;
                caughtUp = attachment;
                const { selected } = watch.view;
                if (selected && selected !== shown.at(-1)) shown = [...shown, selected];
                yield* runner.project(watch.view);
                yield* children.project();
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
          if (reattaching) yield* Fiber.interrupt(reattaching);
          const turn = runner.active;
          if (turn) yield* runner.finish(turn, { status: "cancelled" }, "broken");
          yield* waits.expire();
          yield* runner.abandon();
          yield* children.detach();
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
        // A live watch can still describe a lost connection. Resume from its cursor and require
        // a fresh caught-up event before returning history, including late archive provenance.
        const history = yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            shared.link
              .session(attachment.sessionId)
              .watch(transcript, transcriptView(), { from: attachment.watch.snapshot() }),
          ),
          (watch) =>
            Effect.gen(function* () {
              const { feed } = watch;
              yield* Effect.callback<void>((resume) => {
                const ready = () => {
                  if (feed.view.state === "replaying" || feed.view.state === "lost") return;
                  unsubscribe();
                  resume(Effect.void);
                };
                const unsubscribe = feed.subscribe(ready);
                ready();
                return Effect.sync(unsubscribe);
              });
              if (feed.view.state !== "live")
                return yield* lumeProtocolError(
                  `Cannot read lume history: feed is ${feed.view.state}`,
                );
              return yield* lumeCall("session.history", async () =>
                completeTranscript(await registration.session(), watch),
              );
            }),
          (watch) => Effect.promise(() => watch.close()),
        ).pipe(Effect.timeoutOption("30 seconds"));
        if (history._tag === "None")
          return yield* lumeProtocolError(
            "Timed out waiting for complete lume history. Retry the snapshot.",
          );
        const view = history.value;
        const threadId = current.appThreadId ?? input.threadId;
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        for (const { id, at, ...shown } of lumeConversation(view.turns, children.threadOf)) {
          const createdAt = at === undefined ? now : DateTime.makeUnsafe(at);
          messages.push({
            id: idAllocator.derive.messageFromProviderItem({
              driver: LUME_PROVIDER,
              nativeItemId: `${options.instanceId}:${attachment.sessionId}:${id}`,
            }),
            threadId,
            runId: null,
            nodeId: null,
            ...shown,
            attachments: [],
            streaming: false,
            creationSource: "provider",
            createdAt,
            updatedAt: createdAt,
          });
        }
        return {
          providerThread: current,
          messages,
          runtimeRequests: [],
        } satisfies ProviderAdapter.ProviderAdapterThreadSnapshot;
      });

      /** Shows what T3 still lists of a Session lume no longer has as ended. */
      const loseWork = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
        storedTurns: Effect.Effect<ProviderAdapter.ProviderAdapterStoredTurns> | undefined,
      ) {
        yield* children.lose();
        const { cut } = storedTurns === undefined ? { cut: [] } : yield* storedTurns;
        const lostAt = yield* DateTime.now;
        for (const { runId, items: stored } of cut) {
          cutRuns.add(runId);
          for (const item of stored)
            if (
              (item.type === "command_execution" || item.type === "dynamic_tool") &&
              isOrchestrationV2WorkActive(item.status)
            )
              yield* emit({
                type: "turn_item.updated",
                driver: LUME_PROVIDER,
                turnItem: {
                  ...item,
                  status: "interrupted",
                  completedAt: lostAt,
                  updatedAt: lostAt,
                },
              });
        }
        yield* emit({
          type: "provider_thread.updated",
          driver: LUME_PROVIDER,
          providerThread: { ...providerThread, pendingBackgroundTasks: [], updatedAt: lostAt },
        });
        nativeSessionGone = true;
      });

      const startTurn = (args: ProviderAdapter.ProviderAdapterTurnInput) =>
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
                // A start fails only before its send; a send that fails ends the turn instead.
                refusedBeforePrompt: true,
              }),
          ),
        );

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver: LUME_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return records.session;
        },
        events: Stream.fromQueue(events),
        // Keep watching for turns started by other lume clients after a reply ends.
        idleTimeoutMs: 30 * 60 * 1000,
        // Keeps the session, and so the children it follows, while lume still runs them.
        hasPendingBackgroundWork: Effect.sync(
          () => runner.pendingBackgroundWork || children.running,
        ),
        takeOverBackgroundWork: (thread, runId, commit) =>
          Effect.suspend(() => {
            if (!registration.valid(thread)) return commit(undefined);
            cutRuns.add(runId);
            return commit(background.tasks);
          }).pipe(eventPermit.withPermits(1)),
        awaitLiveHistory: Effect.gen(function* () {
          const attachment = registration.attachment;
          if (attachment === undefined) {
            // Only a definitive deletion can fall through to the existing session replacement.
            if (nativeSessionGone) return;
            return yield* lumeProtocolError("This lume thread is not attached");
          }
          const { watch } = attachment;
          const link = shared.link.link;
          const readiness = () => {
            if (registration.attachment !== attachment)
              return lumeProtocolError("The attached lume session changed");
            const feed = watch.feed.view;
            if (feed.state === "failed") return lumeProtocolError(feed.error.message);
            const connection = link.view;
            if (connection.state === "failed") return lumeProtocolError(connection.failure.message);
            return connection.state === "open" && feed.state === "live" ? Effect.void : undefined;
          };
          while (true) {
            yield* Effect.callback<void, ProviderAdapter.ProviderAdapterProtocolError>((resume) => {
              const current = readiness();
              if (current !== undefined) return resume(current);
              const check = () => {
                const ready = readiness();
                if (ready === undefined) return;
                unsubscribe();
                resume(ready);
              };
              const offFeed = watch.feed.subscribe(check);
              const offLink = link.subscribe(check);
              const unsubscribe = () => {
                offFeed();
                offLink();
              };
              check();
              return Effect.sync(unsubscribe);
            });
            // A live watch can be ahead of the inbox. Project under its permit and recheck in
            // case another reconnect began while we waited for the permit.
            const projected = yield* Effect.gen(function* () {
              const ready = readiness();
              if (ready === undefined) return false;
              yield* ready;
              yield* runner.retryFailedWakes;
              yield* runner.project(watch.view);
              const stillReady = readiness();
              if (stillReady === undefined) return false;
              yield* stillReady;
              return true;
            }).pipe(eventPermit.withPermits(1));
            if (projected) return;
          }
        }).pipe(Effect.withSpan("LumeAdapterV2.awaitLiveHistory")),
        // Whatever T3 selected: the Session runs its own model until a pick reaches it.
        getModelContextWindow: () => lumeContextWindow(catalogue(), sessionModel()),
        compactsBeforePrompt: true,
        // A skill command is a prompt, so it carries T3's context; a compaction has nowhere to.
        runsSlashCommand: (message) => lumeCompactFocus(message) !== undefined,
        ensureThread: (args) =>
          registration.register(args).pipe(
            Effect.tap(readWindow),
            Effect.tap(refreshCatalog),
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
          Effect.suspend(() =>
            // The first projection places what it shows by what T3 showed before.
            args.storedTurns === undefined || registration.attachment !== undefined
              ? Effect.void
              : Effect.map(args.storedTurns, (stored) =>
                  runner.restore(stored, args.restartContinuationRunId),
                ),
          ).pipe(
            Effect.andThen(() => {
              children.expect(args.knownChildren ?? []);
              return registration.register({
                threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
                modelSelection: args.modelSelection ?? input.modelSelection,
                runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
                existingProviderThread: args.providerThread,
              });
            }),
            Effect.tapError((cause) =>
              isLumeSessionGone(cause)
                ? loseWork(args.providerThread, args.storedTurns).pipe(eventPermit.withPermits(1))
                : Effect.void,
            ),
            Effect.tap(readWindow),
            Effect.tap(refreshCatalog),
            Effect.tap(() => children.resume().pipe(eventPermit.withPermits(1))),
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: LUME_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  ...(isLumeSessionGone(cause) ? { nativeThreadGone: true } : {}),
                  cause,
                }),
            ),
          ),
        retryRestartLoad: ({ runId, retryRunId }) =>
          Effect.sync(() => runner.retryRestart(runId, retryRunId)),
        endRestartLoad: ({ runId }) => runner.endRestart(runId),
        startTurn,
        resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
        // A `/compact` message is a turn like any other, which the runner sends as a compaction.
        compactThread: startTurn,
        steerTurn: (args) =>
          runner.prepareSteer(args).pipe(
            Effect.flatMap((ready) => runner.steer(args, ready).pipe(commands.withPermits(1))),
            // lume's answers may wait out a reconnect, which must not hold a Stop.
            Effect.flatten,
            Effect.mapError((cause) =>
              cause._tag === "ProviderAdapterSteerDeclinedError"
                ? cause
                : new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: LUME_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
            ),
          ),
        replyStopRefusal: runner.replyStopRefusal,
        interruptTurn: (args) =>
          runner.interrupt(args).pipe(
            commands.withPermits(1),
            Effect.flatten,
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
        stopSubagent: (args) =>
          registration.valid(args.providerThread)
            ? children.stop(args.nativeTaskId, args.requestedAt)
            : lumeProtocolError("This lume thread is not loaded"),
        stopTask: ({ providerThread, taskId }) =>
          registration.valid(providerThread)
            ? stopLumeTask(registration.session, taskId)
            : lumeProtocolError("This lume thread is not loaded"),
        // lume's runtime policy asks no approvals, so only questions reach T3 as requests.
        respondToRuntimeRequest: (args) =>
          waits.respond(registration.session, args).pipe(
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
  return {
    ...enforceLumePolicy(adapter),
    skillsForCwd: (cwd: string) =>
      lumeCall("skill.list", async () =>
        readProjectSkills(await lumeClient(), cwd, catalogue()?.skills),
      ),
  };
});

export type LumeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;
