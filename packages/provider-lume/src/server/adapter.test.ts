import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ObservedItem, ObservedSessionEvent } from "@repo/protocol";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { LumeSettings } from "../settings.ts";
import { makeLumeAdapterV2 } from "./adapter.ts";
import { makeFakeLume, type FakeLumeOptions } from "./fakeLume.testkit.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const INSTANCE_ID = ProviderInstanceId.make("lume");
const THREAD_ID = ThreadId.make("thread-lume-test");
const SESSION_ID = ProviderSessionId.make("provider-session-lume-test");
const settings = Schema.decodeSync(LumeSettings)({
  enabled: true,
  commandPath: "lume",
  trustWorkspace: true,
});
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const modelSelection = { instanceId: INSTANCE_ID, model: "default" };
const usage = { input: 10, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 12 };
const timing = { startedAt: 0, completedAt: 1, durationMs: 1 };

type Event = ProviderAdapter.ProviderAdapterV2Event;
type ContinuationRequest = ProviderContinuationRequests.ProviderContinuationRequest;

const open = Effect.fnUntraced(function* (fakeOptions: FakeLumeOptions = {}) {
  const fake = yield* makeFakeLume(fakeOptions);
  const continuations = yield* Queue.unbounded<ContinuationRequest>();
  const adapter = yield* makeLumeAdapterV2({
    instanceId: INSTANCE_ID,
    settings,
    environment: {},
    continuationRequests: { offer: (request) => Queue.offer(continuations, request) },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const runtime = yield* adapter
    .openSession({
      threadId: THREAD_ID,
      providerSessionId: SESSION_ID,
      modelSelection,
      runtimePolicy,
    })
    .pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
      Scope.provide(scope),
    );
  const emitted = yield* Queue.unbounded<Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = <A extends Event>(predicate: (event: Event) => event is A) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });
  /** Every event up to and including the first `predicate` accepts. */
  const takeUntil = (predicate: (event: Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<Event> = [];
      while (true) {
        const event = yield* Queue.take(emitted);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    });
  const providerThread = yield* runtime.ensureThread({
    threadId: THREAD_ID,
    modelSelection,
    runtimePolicy,
  });
  return { fake, runtime, scope, takeEvent, takeUntil, continuations, providerThread };
});

const appThread = Effect.fnUntraced(function* () {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: "project:lume" as OrchestrationV2AppThread["projectId"],
    title: "lume test thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  } satisfies OrchestrationV2AppThread;
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  ordinal: number,
  continuation?: ContinuationRequest,
) {
  const runId = RunId.make(`run:lume:${ordinal}`);
  yield* runtime.startTurn({
    appThread: yield* appThread(),
    threadId: THREAD_ID,
    runId,
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread,
    message: {
      messageId: continuation?.messageId ?? MessageId.make(`message:lume:${ordinal}`),
      text: continuation === undefined ? "Hello lume" : "",
      attachments: [],
      createdBy: continuation === undefined ? "user" : "agent",
      creationSource: continuation === undefined ? "web" : "provider",
    },
    modelSelection,
    runtimePolicy,
  });
});

const lifecycle = (
  turnId: string,
  state: "queued" | "running" | "waiting" | "done",
  pendingEntryIds?: ReadonlyArray<string>,
): ObservedSessionEvent => ({
  type: "turn_lifecycle",
  lifecycle: {
    turnId,
    state,
    running: state === "running" ? 1 : 0,
    inputs: { v: 1, wakeEntryIds: [], ...(pendingEntryIds ? { pendingEntryIds } : {}) },
  },
});
const part = (responseId: string, size: number, revision = 1) => ({
  stepIndex: 0,
  responseId,
  contentIndex: 0,
  revision,
  bounds: { bytesSeen: size, retainedBytes: size, omittedBytes: 0 },
});
const text = (responseId: string, textSnapshot: string): ObservedSessionEvent => ({
  type: "assistant_text_update",
  ...part(responseId, textSnapshot.length),
  textSnapshot,
});
const runningAtAttach = (extra: Record<string, unknown>) => ({
  liveState: {
    state: "busy",
    turnLifecycle: { turnId: "t1", state: "running", running: 1 },
    ...extra,
  },
});
const question: ObservedItem = {
  id: "q1",
  title: "Setup",
  opener: { extensionId: "attention" },
  blocking: false,
  openedAt: "2026-01-01T00:00:00.000Z",
  state: "open",
  answers: [],
  blocks: [{ kind: "input", header: "Go", prompt: "Proceed?", field: { type: "confirm" } }],
};
const turnEnd = (extra: Partial<Extract<ObservedSessionEvent, { type: "turn_end" }>> = {}) =>
  ({
    type: "turn_end",
    stopCause: "completed",
    finalText: "",
    usage,
    costUsd: 0,
    timing,
    overflow: false,
    ...extra,
  }) satisfies ObservedSessionEvent;
/** A whole turn lume ran on its own, as a background wake does. */
const wakeTurn = (turnId: string, reply: string): ReadonlyArray<ObservedSessionEvent> => [
  lifecycle(turnId, "queued"),
  lifecycle(turnId, "running"),
  text(`${turnId}-response`, reply),
  turnEnd({ finalText: reply }),
  lifecycle(turnId, "done"),
];

const pendingWork = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  runtime.hasPendingBackgroundWork ?? Effect.succeed(false);
const isTerminal = (event: Event): event is Extract<Event, { type: "turn.terminal" }> =>
  event.type === "turn.terminal";
const isMessage = (event: Event): event is Extract<Event, { type: "message.updated" }> =>
  event.type === "message.updated" && !event.message.streaming;
const isTool = (
  event: Event,
): event is Extract<Event, { type: "turn_item.updated" }> & {
  readonly turnItem: { readonly type: "command_execution" };
} => event.type === "turn_item.updated" && event.turnItem.type === "command_execution";
const isRequest = (event: Event): event is Extract<Event, { type: "runtime_request.updated" }> =>
  event.type === "runtime_request.updated";
const isCompaction = (
  event: Event,
): event is Extract<Event, { type: "turn_item.updated" }> & {
  readonly turnItem: { readonly type: "compaction" };
} => event.type === "turn_item.updated" && event.turnItem.type === "compaction";
const isSessionError = (event: Event) =>
  event.type === "provider_session.updated" && event.providerSession.status === "error";
const isBackgroundUpdate = (
  event: Event,
): event is Extract<Event, { type: "provider_thread.updated" }> =>
  event.type === "provider_thread.updated" &&
  event.providerThread.pendingBackgroundTasks !== undefined;

/** Sends a T3 turn and has lume admit it as `turnId`. */
const sendTurn = Effect.fnUntraced(function* (
  opened: Effect.Success<ReturnType<typeof open>>,
  turnId: string,
) {
  yield* startTurn(opened.runtime, opened.providerThread, 1);
  const send = yield* opened.fake.takeRequest("session.send");
  yield* opened.fake.emit(
    {
      type: "pending_inputs_changed",
      inputs: [
        {
          id: "pending-1",
          delivery: "queue",
          inputId: String(send.input["inputId"]),
          preview: "Hello lume",
        },
      ],
    },
    lifecycle(turnId, "queued", ["pending-1"]),
    lifecycle(turnId, "running", ["pending-1"]),
  );
});

const adopt = Effect.fnUntraced(function* (
  opened: Effect.Success<ReturnType<typeof open>>,
  request: ContinuationRequest,
  ordinal: number,
) {
  const dispatched = yield* (request.dispatchIfCurrent ?? Effect.asSome)(Effect.void);
  assert.isTrue(Option.isSome(dispatched), "the wake must still be current");
  yield* startTurn(opened.runtime, opened.providerThread, ordinal, request);
});

describe("LumeAdapterV2", () => {
  it.effect("keeps every unclaimed wake for the continuation that adopts it", () =>
    Effect.gen(function* () {
      const opened = yield* open();
      yield* opened.fake.emit(...wakeTurn("t1", "first wake"), ...wakeTurn("t2", "second wake"));
      const first = yield* Queue.take(opened.continuations);
      const second = yield* Queue.take(opened.continuations);

      yield* adopt(opened, first, 1);
      assert.equal((yield* opened.takeEvent(isMessage)).message.text, "first wake");
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
      yield* adopt(opened, second, 2);
      assert.equal((yield* opened.takeEvent(isMessage)).message.text, "second wake");
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tears the bridges down when lume never answers the close", () =>
    Effect.gen(function* () {
      const opened = yield* open();
      yield* opened.fake.hang;
      const closing = yield* Scope.close(opened.scope, Exit.void).pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(closing);
      yield* opened.fake.allStdinClosed;
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts a turn already running when T3 attaches, with its early output", () =>
    Effect.gen(function* () {
      const opened = yield* open({
        liveState: { state: "busy", turnLifecycle: { turnId: "t1", state: "running", running: 1 } },
        onModels: [text("t1-response", "early output")],
      });
      const wake = yield* Queue.take(opened.continuations);
      yield* opened.fake.emit(turnEnd(), lifecycle("t1", "done"));
      yield* adopt(opened, wake, 1);
      assert.equal((yield* opened.takeEvent(isMessage)).message.text, "early output");
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the session busy for a background call running before T3 attached", () =>
    Effect.gen(function* () {
      const opened = yield* open({
        liveState: {
          backgroundCalls: [{ callId: "c9", toolName: "bash", service: true, startedAt: 0 }],
        },
      });
      assert.isTrue(yield* pendingWork(opened.runtime));
      const seeded = yield* opened.takeEvent(isBackgroundUpdate);
      assert.deepEqual(
        seeded.providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
        ["c9"],
      );
      yield* opened.fake.emit({
        type: "call_end",
        callId: "c9",
        toolCallId: "tool-9",
        toolName: "bash",
        status: "completed",
      });
      const update = yield* opened.takeEvent(isBackgroundUpdate);
      assert.deepEqual(update.providerThread.pendingBackgroundTasks, []);
      assert.isFalse(yield* pendingWork(opened.runtime));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not wake for a parent still waiting after its turn ended", () =>
    Effect.gen(function* () {
      const opened = yield* open();
      yield* sendTurn(opened, "t1");
      yield* opened.fake.emit(turnEnd(), lifecycle("t1", "waiting"));
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
      yield* opened.fake.emit(
        lifecycle("t2", "queued"),
        lifecycle("t2", "running"),
        lifecycle("t1", "done"),
        text("t2-response", "child report"),
        turnEnd({ finalText: "child report" }),
        lifecycle("t2", "done"),
      );
      const wake = yield* Queue.take(opened.continuations);
      assert.equal(yield* Queue.size(opened.continuations), 0);
      yield* adopt(opened, wake, 2);
      assert.equal((yield* opened.takeEvent(isMessage)).message.text, "child report");
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles a background call from its end, not from its turn's", () =>
    Effect.gen(function* () {
      const opened = yield* open();
      yield* sendTurn(opened, "t1");
      const input = { type: "json", value: { command: "sleep 9" } } as const;
      const identity = { toolCallId: "tool-1", toolId: "builtin:bash", toolName: "bash" };
      yield* opened.fake.emit(
        {
          type: "tool_start",
          stepIndex: 0,
          revision: 1,
          responseId: "r1",
          ...identity,
          input,
          callId: "c1",
        },
        {
          type: "call_background",
          callId: "c1",
          toolCallId: "tool-1",
          toolName: "bash",
          service: false,
          startedAt: 0,
        },
        {
          type: "tool_end",
          stepIndex: 0,
          revision: 2,
          responseId: "r1",
          ...identity,
          outcome: {
            toolCallId: "tool-1",
            toolName: "bash",
            input,
            status: "background",
            output: { type: "json", value: "Started c1" },
            isError: false,
          },
        },
        turnEnd(),
      );
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
      assert.isTrue(yield* pendingWork(opened.runtime));
      yield* opened.fake.emit({
        type: "call_end",
        callId: "c1",
        toolCallId: "tool-1",
        toolName: "bash",
        status: "killed",
      });
      const settled = yield* opened.takeEvent(isTool);
      assert.equal(settled.turnItem.status, "interrupted");
      assert.equal(settled.turnItem.input, "sleep 9");
      assert.isFalse(yield* pendingWork(opened.runtime));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads a turn lume ended on a quota as a usage limit", () =>
    Effect.gen(function* () {
      const opened = yield* open();
      yield* sendTurn(opened, "t1");
      yield* opened.fake.emit(
        turnEnd({
          stopCause: "error",
          errorMessage: "Out of quota.",
          failureKind: "quota",
          limits: [
            {
              model: "openrouter/test/model",
              accounts: [{ account: "default", reason: "quota", resetsAt: Date.UTC(2026, 1, 1) }],
            },
          ],
        }),
      );
      const terminal = yield* opened.takeEvent(isTerminal);
      assert.equal(terminal.status, "failed");
      assert.deepInclude(terminal.status === "failed" ? terminal.failure : {}, {
        class: "usage_limit",
        resetAt: "2026-02-01T00:00:00.000Z",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails the running turn when the bridge dies", () =>
    Effect.gen(function* () {
      const opened = yield* open();
      yield* sendTurn(opened, "t1");
      yield* opened.fake.die;
      const terminal = yield* opened.takeEvent(isTerminal);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.threadDisposition, "broken");
      assert.equal(terminal.status === "failed" ? terminal.failure.class : null, "transport_error");
      assert.equal(opened.runtime.providerSession.status, "error");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("continues text lume was streaming when T3 attached", () =>
    Effect.gen(function* () {
      const opened = yield* open(
        runningAtAttach({ assistantText: [{ ...part("t1-response", 6), textSnapshot: "Hello " }] }),
      );
      const wake = yield* Queue.take(opened.continuations);
      yield* opened.fake.emit(
        { type: "assistant_text_append", ...part("t1-response", 11, 2), offset: 6, text: "world" },
        turnEnd({ finalText: "Hello world" }),
        lifecycle("t1", "done"),
      );
      yield* adopt(opened, wake, 1);
      assert.equal((yield* opened.takeEvent(isMessage)).message.text, "Hello world");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a tool lume was running when T3 attached", () =>
    Effect.gen(function* () {
      const identity = { toolCallId: "tool-1", toolId: "builtin:bash", toolName: "bash" };
      const input = { type: "json", value: { command: "sleep 9" } } as const;
      const opened = yield* open(
        runningAtAttach({
          toolActivity: [
            { stepIndex: 0, responseId: "r1", ...identity, revision: 1, phase: "execution", input },
          ],
        }),
      );
      const wake = yield* Queue.take(opened.continuations);
      yield* opened.fake.emit(
        {
          type: "tool_end",
          stepIndex: 0,
          responseId: "r1",
          ...identity,
          revision: 2,
          outcome: {
            toolCallId: "tool-1",
            toolName: "bash",
            input,
            status: "success",
            output: { type: "json", value: "slept" },
            isError: false,
          },
        },
        turnEnd(),
        lifecycle("t1", "done"),
      );
      yield* adopt(opened, wake, 1);
      const rows = (yield* opened.takeUntil(isTerminal)).filter(isTool);
      assert.deepEqual(
        rows.map((row) => [row.turnItem.status, row.turnItem.input, row.turnItem.output]),
        [
          ["running", "sleep 9", undefined],
          ["completed", "sleep 9", "slept"],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a compaction lume was running when T3 attached", () =>
    Effect.gen(function* () {
      const opened = yield* open(
        runningAtAttach({
          compaction: {
            entryId: "cp1",
            reason: "auto",
            startedAt: 0,
            summary: { text: "So far", bounds: part("cp1", 6).bounds },
          },
        }),
      );
      const wake = yield* Queue.take(opened.continuations);
      yield* opened.fake.emit(
        { type: "compaction_end", outcome: "completed", entryId: "cp1" },
        turnEnd(),
        lifecycle("t1", "done"),
      );
      yield* adopt(opened, wake, 1);
      const items = (yield* opened.takeUntil(isTerminal)).filter(isCompaction);
      const last = items.at(-1)?.turnItem;
      assert.equal(items[0]?.turnItem.status, "running");
      assert.deepEqual([last?.status, last?.summary], ["completed", "So far"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops showing a background call as running when the bridge dies", () =>
    Effect.gen(function* () {
      const opened = yield* open();
      yield* sendTurn(opened, "t1");
      const input = { type: "json", value: { command: "sleep 9" } } as const;
      const identity = { toolCallId: "tool-1", toolId: "builtin:bash", toolName: "bash" };
      yield* opened.fake.emit(
        { type: "tool_start", stepIndex: 0, revision: 1, responseId: "r1", ...identity, input },
        {
          type: "call_background",
          callId: "c1",
          toolCallId: "tool-1",
          toolName: "bash",
          service: false,
          startedAt: 0,
        },
        {
          type: "tool_end",
          stepIndex: 0,
          revision: 2,
          responseId: "r1",
          ...identity,
          outcome: {
            toolCallId: "tool-1",
            toolName: "bash",
            input,
            status: "background",
            output: { type: "json", value: "Started c1" },
            isError: false,
          },
        },
        turnEnd(),
      );
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
      yield* opened.fake.die;
      const lost = yield* opened.takeUntil(isSessionError);
      assert.deepEqual(
        lost.filter(isTool).map((row) => row.turnItem.status),
        ["failed"],
      );
      assert.isTrue(
        lost.some((event) => event.type === "background_work.updated" && !event.pending),
      );
      assert.isFalse(yield* pendingWork(opened.runtime));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("expires an open question when the bridge dies and reopens it on reconnect", () =>
    Effect.gen(function* () {
      const openItems: Array<ObservedItem> = [];
      const opened = yield* open({ openItems });
      yield* opened.fake.emit({ type: "item_opened", item: question });
      openItems.push(question);
      const asked = (yield* opened.takeEvent(isRequest)).runtimeRequest;
      assert.equal(asked.status, "pending");

      yield* opened.fake.die;
      const lost = (yield* opened.takeUntil(isSessionError)).filter(isRequest);
      assert.deepEqual(
        lost.map((event) => [event.runtimeRequest.id, event.runtimeRequest.status]),
        [[asked.id, "expired"]],
      );
      const answer = yield* opened.runtime
        .respondToRuntimeRequest({ requestId: asked.id, decision: "decline" })
        .pipe(Effect.flip);
      assert.include(String(answer.cause), "no longer open");

      yield* opened.runtime.resumeThread({ providerThread: opened.providerThread });
      yield* opened.fake.emit({ type: "busy" });
      const reopened = (yield* opened.takeUntil(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "running",
      )).filter(isRequest);
      assert.equal(reopened.length, 1);
      assert.notEqual(reopened[0]?.runtimeRequest.id, asked.id);
      assert.equal(reopened[0]?.runtimeRequest.status, "pending");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives lume T3's MCP server, with its bearer, when the thread has one", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-lume-mcp"),
        threadId: THREAD_ID,
        providerSessionId: "mcp-session-lume",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-lume-token",
        browserToolsAvailable: false,
      });
      const opened = yield* open();
      const [attach] = opened.fake.requests("session.attach");
      assert.deepEqual(attach?.input["extensionInputs"], {
        mcp: [
          {
            id: "t3-code",
            transport: "http",
            url: "http://127.0.0.1:43123/mcp",
            headers: { Authorization: "Bearer secret-lume-token" },
          },
        ],
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
