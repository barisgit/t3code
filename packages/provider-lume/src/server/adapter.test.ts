import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { recordedAt } from "@repo/transcript/testing";
import {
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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { LumeSettings } from "../settings.ts";
import { makeLumeAdapterV2 } from "./adapter.ts";
import { lumeCheckout } from "./connection.ts";
import { lumeInputText } from "./projection.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const INSTANCE_ID = ProviderInstanceId.make("lume");
const THREAD_ID = ThreadId.make("thread-lume-test");
const settings = Schema.decodeSync(LumeSettings)({ enabled: true });
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const modelSelection = { instanceId: INSTANCE_ID, model: "default" };

type Event = ProviderAdapter.ProviderAdapterV2Event;
type TurnItemEvent = Extract<Event, { type: "turn_item.updated" }>;

const isTerminal = (event: Event): event is Extract<Event, { type: "turn.terminal" }> =>
  event.type === "turn.terminal";
const isBound = (event: Event): event is Extract<Event, { type: "provider_turn.updated" }> =>
  event.type === "provider_turn.updated" && event.providerTurn.nativeTurnRef !== null;
const itemOf =
  <T extends TurnItemEvent["turnItem"]["type"]>(type: T, status?: string) =>
  (
    event: Event,
  ): event is TurnItemEvent & { turnItem: Extract<TurnItemEvent["turnItem"], { type: T }> } =>
    event.type === "turn_item.updated" &&
    event.turnItem.type === type &&
    (status === undefined || event.turnItem.status === status);

const open = Effect.fnUntraced(function* (
  host: TestLumeHost,
  existingProviderThread?: OrchestrationV2ProviderThread,
) {
  const adapter = yield* makeLumeAdapterV2({
    instanceId: INSTANCE_ID,
    settings,
    environment: {},
    connector: host.connector,
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: ProviderSessionId.make(`provider-session-${host.opens.length + 1}`),
    modelSelection,
    runtimePolicy,
  });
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
    ...(existingProviderThread === undefined ? {} : { existingProviderThread }),
  });
  return { runtime, takeEvent, takeUntil, providerThread };
});

type Opened = Effect.Success<ReturnType<typeof open>>;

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

/** Starts a T3 turn and waits until lume admitted its input; returns the key it was sent under. */
const sendTurn = Effect.fnUntraced(function* (host: TestLumeHost, opened: Opened, ordinal = 1) {
  const runId = RunId.make(`run:lume:${ordinal}`);
  yield* opened.runtime.startTurn({
    appThread: yield* appThread(),
    threadId: THREAD_ID,
    runId,
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread: opened.providerThread,
    message: {
      messageId: MessageId.make(`message:lume:${ordinal}`),
      text: "Hello lume",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy,
  });
  const bound = yield* opened.takeEvent(isBound);
  const sent = host.session().sends.at(-1)!;
  return { key: sent.key, providerTurn: bound.providerTurn };
});

describe("LumeAdapterV2", () => {
  it.effect(
    "opens a new Session in the project's checkout and reopens the one a thread names",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const first = yield* open(host);
        assert.deepEqual(host.opens, [{ checkout: lumeCheckout("/workspace") }]);
        assert.equal(first.providerThread.nativeThreadRef?.nativeId, "session-1");

        const resumed = yield* open(host, first.providerThread);
        assert.deepEqual(host.opens.at(-1), { id: "session-1" });
        assert.equal(resumed.providerThread.id, first.providerThread.id);
        assert.equal(host.sessions.size, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a prompt's live thinking, text and tool call, then ends the turn", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      assert.equal(lumeInputText(session.sends[0]!.input), "Hello lume");

      const item = session.start(key);
      session.write((log) => {
        log.stepIntent(item, "c1");
        log.reasoning(item, "c1", 0, "Weighing it", { startedAt: recordedAt(3) });
      });
      const thinking = yield* opened.takeEvent(itemOf("reasoning", "running"));
      assert.equal(thinking.turnItem.text, "Weighing it");

      session.write((log) => {
        log.batch(item, "c1", 0, "Hi");
        log.stepDone(item, "c1", "Hi there", 0, { reasoning: "Weighing it" });
        log.tool(item, "t1", "bash", { command: "ls" });
        log.settle(item, "t1", { status: "done", value: { exitCode: 0 }, text: "file.txt" });
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);

      const items = events.filter(
        (event): event is TurnItemEvent => event.type === "turn_item.updated",
      );
      const last = (type: TurnItemEvent["turnItem"]["type"]) =>
        items.findLast((event) => event.turnItem.type === type)?.turnItem;
      const reasoning = last("reasoning");
      assert.equal(reasoning?.id, thinking.turnItem.id, "recorded thinking keeps its live item");
      assert.equal(reasoning?.status, "completed");
      const reply = last("assistant_message");
      assert.equal(reply?.type === "assistant_message" && reply.text, "Hi there");
      assert.equal(reply?.status, "completed");
      const tool = last("command_execution");
      assert.deepInclude(tool, { status: "completed", input: "ls", output: "file.txt" });
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails the turn with the failure lume recorded", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) =>
        log.end(item, {
          failure: { kind: "provider", message: "The model is down.", retryable: false },
        }),
      );
      const terminal = yield* opened.takeEvent(isTerminal);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.failure?.message, "The model is down.");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("withdraws an input lume has not run, and aborts one it runs", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const queued = yield* sendTurn(host, opened, 1);
      yield* opened.runtime.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: queued.providerTurn.id,
      });
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "interrupted");
      assert.deepEqual(host.session().aborted, []);

      const running = yield* sendTurn(host, opened, 2);
      const session = host.session();
      const item = session.start(running.key);
      const interrupting = yield* opened.runtime
        .interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      const terminal = yield* opened.takeEvent(isTerminal).pipe(Effect.forkScoped);
      assert.equal(yield* Effect.promise(() => session.firstAbort), running.key);
      session.write((log) =>
        log.end(item, { failure: { kind: "aborted", message: "Stopped.", retryable: false } }),
      );
      assert.equal((yield* Fiber.join(terminal)).status, "interrupted");
      yield* Fiber.join(interrupting);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("carries a turn on across a lost connection", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      yield* Effect.promise(() => host.dropConnection());
      session.write((log) => {
        log.step(item, "c1", ["After the gap"]);
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);
      const reply = events.findLast(itemOf("assistant_message"));
      assert.equal(reply?.turnItem.text, "After the gap");
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
