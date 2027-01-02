// T3 Code restarted while its lume host keeps the session: the real orchestrator, recovery, start
// service and lume adapter, each "process" on the database the one before it left.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeLumeAdapterV2 } from "../../../../packages/provider-lume/src/server/adapter.ts";
import {
  TestLumeHost,
  type TestLumeSession,
} from "../../../../packages/provider-lume/src/server/lumeHost.testkit.ts";
import { LumeSettings } from "../../../../packages/provider-lume/src/settings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { threadWaits } from "../../testkit/ThreadWaits.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const LUME = ProviderInstanceId.make("lume");
/** Any other provider, whose work ends with T3: a second instance with its own host. */
const OTHER = ProviderInstanceId.make("other");
const threadId = ThreadId.make("thread:restart");
const settings = Schema.decodeSync(LumeSettings)({ enabled: true });
const modelSelection: ModelSelection = { instanceId: LUME, model: "default" };

/** What a test sees and sets of the T3 processes themselves. */
interface Server {
  /** Set by a test: lume's instance is being rebuilt for new settings. */
  rebuilding: boolean;
  /** Completes when Settings replaces the current instance; the replacement is still live. */
  retired: Effect.Effect<void>;
  /** Done once lume's instance was looked for meanwhile. */
  readonly missed: Deferred.Deferred<void>;
  /** The instance each MCP credential of the thread was for, the valid one last. */
  readonly issued: Array<ProviderInstanceId>;
  /** Set by a test: what comes between T3 sending a Stop on and it reaching lume's adapter. */
  beforeInterrupt: Effect.Effect<void>;
  onTakeover: () => void;
  beforeResume: Effect.Effect<void>;
  beforeWakeDispatch: Effect.Effect<void>;
  /** Runs a statement on the database, such as to have a write fail. */
  readonly sql: SqlClient.SqlClient;
  /** Done once lume's adapter has answered a Stop. */
  readonly interrupted: Deferred.Deferred<void>;
}

/** The registry with a gap where the instance is while its settings change. */
const layerWhileRebuilding = (server: Server) =>
  Layer.effect(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Effect.map(ProviderAdapterRegistry.ProviderAdapterRegistryV2, (adapters) => ({
      ...adapters,
      get: (instanceId) =>
        Effect.suspend(() => {
          if (instanceId !== LUME || !server.rebuilding) return adapters.get(instanceId);
          return Deferred.succeed(server.missed, undefined).pipe(
            Effect.andThen(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
            ),
          );
        }),
    })),
  );

const layerRecordedCredentials = (server: Server) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.map(McpSessionRegistry.McpSessionRegistry, (credentials) => ({
      ...credentials,
      issue: (input) => {
        if (input.threadId === threadId) server.issued.push(input.providerInstanceId);
        return credentials.issue(input);
      },
    })),
  ).pipe(Layer.provide(McpSessionRegistryTestkit.layer));

const registry = (
  host: TestLumeHost,
  other: TestLumeHost,
  server: Server,
  workOutlivesServer: boolean,
) =>
  ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const adapter = (instanceId: ProviderInstanceId, { connector }: TestLumeHost) =>
        makeLumeAdapterV2({
          instanceId,
          settings,
          environment: {},
          connector,
          continuationRequests: {
            offer: (request) =>
              continuationRequests.offer({
                ...request,
                dispatchIfCurrent: (dispatch, thread) => {
                  const gated = Effect.suspend(() => server.beforeWakeDispatch).pipe(
                    Effect.andThen(dispatch),
                  );
                  return request.dispatchIfCurrent?.(gated, thread) ?? Effect.asSome(gated);
                },
              }),
          },
        });
      const own = yield* adapter(LUME, host);
      const lume: typeof own = {
        ...own,
        get retired() {
          return server.retired;
        },
        openSession: (input) =>
          Effect.map(own.openSession(input), (runtime) => ({
            ...runtime,
            resumeThread: (args) =>
              Effect.suspend(() => server.beforeResume).pipe(
                Effect.andThen(runtime.resumeThread(args)),
              ),
            takeOverBackgroundWork: (thread, runId, commit) =>
              runtime.takeOverBackgroundWork!(thread, runId, (roster) => {
                server.onTakeover();
                return commit(roster);
              }),
            interruptTurn: (args) =>
              Effect.suspend(() => server.beforeInterrupt).pipe(
                Effect.andThen(runtime.interruptTurn(args)),
                Effect.tap(() => Deferred.succeed(server.interrupted, undefined)),
              ),
          })),
      };
      return [
        workOutlivesServer ? lume : Struct.omit(lume, ["workOutlivesServer"]),
        Struct.omit(yield* adapter(OTHER, other), ["workOutlivesServer"]),
      ];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
    Layer.orDie,
  );

let seq = 0;
const controls = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const send = (
    text: string,
    dispatchMode: Extract<
      Parameters<typeof orchestrator.dispatch>[0],
      { type: "message.dispatch" }
    >["dispatchMode"] = { type: "start_immediately" },
    instanceId = LUME,
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${++seq}`),
      threadId,
      messageId: MessageId.make(`message:${seq}`),
      text,
      attachments: [],
      modelSelection: { ...modelSelection, instanceId },
      dispatchMode,
      createdBy: "user",
      creationSource: "web",
    });
  const waits = threadWaits(orchestrator, threadId);
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  /** Closes the thread's lume session, as when it was idle for long. */
  const letGo = Effect.gen(function* () {
    const { providerThreads } = yield* waits.projection;
    for (const { providerInstanceId, providerSessionId } of providerThreads)
      if (providerInstanceId === LUME && providerSessionId !== null)
        yield* providerSessions
          .release({ providerSessionId, reason: "idle_timeout" })
          .pipe(Effect.orDie);
  });
  /** Stops the thread as the client's Stop button does. */
  const stop = Effect.suspend(() =>
    orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`stop:${++seq}`),
      threadId,
    }),
  );
  /** Stops the thread as the phone does, which names the run it shows. */
  const stopOnPhone = Effect.gen(function* () {
    const { runs } = yield* waits.projection;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make(`stop:${++seq}`),
      threadId,
      runId: runs.at(-1)!.id,
      holdQueue: true,
    });
  });
  return { orchestrator, send, stop, stopOnPhone, letGo, ...waits };
});
type Controls = Effect.Success<typeof controls>;

const createThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${++seq}`),
    threadId,
    projectId: ProjectId.make("project:restart"),
    title: "Restart",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

/** One T3 process, or what lume does while there is none. */
type Step =
  | ((t: Controls) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>)
  | { readonly away: () => void };

/** Runs each process of `steps` to its end, all on one database and one lume host. */
const processes = (
  name: string,
  options: { readonly continues: boolean; readonly workEnds?: true },
  steps: (host: TestLumeHost, other: TestLumeHost, server: Server) => ReadonlyArray<Step>,
) =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePersistence.layerMemory);
    const host = new TestLumeHost();
    const other = new TestLumeHost();
    const server: Server = {
      rebuilding: false,
      retired: Effect.never,
      missed: yield* Deferred.make<void>(),
      issued: [],
      beforeInterrupt: Effect.void,
      onTakeover: () => {},
      beforeResume: Effect.void,
      beforeWakeDispatch: Effect.void,
      sql: Context.get(database, SqlClient.SqlClient),
      interrupted: yield* Deferred.make<void>(),
    };
    for (const [index, step] of steps(host, other, server).entries()) {
      if (typeof step === "object") {
        step.away();
        continue;
      }
      yield* Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* recovery.recover;
        yield* (yield* Orchestrator.OrchestratorV2).recoverDelegatedTasks;
        const worker = yield* Effect.forkScoped(EffectWorker.runDaemon);
        const starts = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* Effect.forkScoped(starts.reattachOutlivingWork);
        if (index === 0) yield* createThread;
        yield* step(yield* controls);
        // As in serverRuntimeStartup: the old worker must not claim the next process's continuation.
        yield* Fiber.interrupt(worker);
        yield* recovery.prepareForShutdown.pipe(Effect.ensuring(providerSessions.shutdown));
        yield* recovery.reconcile("shutdown");
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name },
            layerWhileRebuilding(server).pipe(
              Layer.provide(registry(host, other, server, !options.workEnds)),
            ),
            {
              mcpSessionRegistry: layerRecordedCredentials(server),
              databaseLayer: Layer.succeedContext(database),
              runEffectWorker: false,
              continueThreadsAfterServerUpdate: options.continues,
              settings: {
                providerInstances: {
                  [LUME]: { driver: "lume" as never, enabled: true },
                  [OTHER]: { driver: "lume" as never, enabled: true },
                },
              },
            },
          ),
        ),
        Effect.scoped,
      );
    }
  }).pipe(Effect.scoped);

/** Every run's status and the answers shown on it, in run order. */
const shape = (thread: OrchestrationV2ThreadProjection) =>
  thread.runs.map((run) => ({
    status: run.status,
    texts: thread.turnItems.flatMap((item) =>
      item.type === "assistant_message" && item.runId === run.id
        ? [`${item.text}${item.status === "completed" ? "" : ` (${item.status})`}`]
        : [],
    ),
  }));
/** Finds the answer `text` on a thread. */
const shows = (text: string) => (thread: OrchestrationV2ThreadProjection) =>
  thread.turnItems.find((item) => item.type === "assistant_message" && item.text === text);

/** The first thing `read` finds of what T3 asked lume. */
const asked = <A>(host: TestLumeHost, read: () => A) => Effect.promise(() => host.until(read));
/** The input whose text holds `prompt`, once it reached the thread's Session. */
const prompted = (host: TestLumeHost, prompt: string) =>
  asked(host, () =>
    host.sessions
      .get("session-1")
      ?.sends.find(({ input }) => JSON.stringify(input).includes(prompt)),
  );

const say = (session: TestLumeSession, item: string, step: string, text: string) =>
  session.write((log) => log.step(item, step, [text]));
const end = (session: TestLumeSession, item: string) => session.write((log) => log.end(item));

const QUESTION = {
  kind: "questions",
  markdown: "Need input.",
  questions: [
    {
      type: "choice",
      header: "Colour",
      prompt: "Which colour?",
      options: [{ label: "Red" }, { label: "Blue" }],
    },
  ],
};
/** Each question's status and how it can be answered. */
const questions = (thread: OrchestrationV2ThreadProjection) =>
  thread.runtimeRequests.flatMap((request) =>
    request.kind === "user_input" ? [`${request.status}:${request.responseCapability.type}`] : [],
  );

describe("restarting T3 Code while lume runs on", () => {
  /** Sends a message whose run answers once before T3 goes. */
  const cutOff = (host: TestLumeHost) => (t: Controls) =>
    Effect.gen(function* () {
      yield* t.send("ONE");
      const sent = yield* prompted(host, "ONE");
      const session = host.session();
      session.status = "running";
      say(session, session.start(sent.key), "first", "Before.");
      yield* t.until(shows("Before."));
    });
  const refuseOnce = (host: TestLumeHost) => {
    let refusals = 1;
    host.refuseOpen = () => (refusals-- > 0 ? new Error("The host is starting.") : undefined);
  };
  const itemOf = (session: TestLumeSession) => session.sends[0]!.item;
  const finishAway = (host: TestLumeHost) => {
    const session = host.session();
    say(session, itemOf(session), "second", "After.");
    end(session, itemOf(session));
    session.status = "idle";
  };

  it.live("goes on with a run that still runs, and sends nothing behind it", () =>
    processes("restart-running", { continues: true }, (host) => [
      cutOff(host),
      (t) =>
        Effect.gen(function* () {
          const session = host.session();
          yield* t.followed(2);
          say(session, itemOf(session), "second", "After.");
          end(session, itemOf(session));
          yield* t.settled(2);
          assert.deepEqual(shape(yield* t.projection), [
            { status: "cancelled", texts: ["Before."] },
            { status: "completed", texts: ["After."] },
          ]);
          assert.equal(session.sends.length, 1);
        }),
    ]),
  );

  it.live.each([
    { name: "refuses the session", away: (host: TestLumeHost) => refuseOnce(host) },
    {
      name: "loses the connection as it opens the session",
      away: (host: TestLumeHost) => {
        let drops = 1;
        host.refuseOpen = () => {
          if (drops-- > 0) void host.dropConnection();
          return undefined;
        };
      },
    },
  ])("goes on with a run in its own session after lume $name", ({ away }) =>
    processes("restart-open-fails", { continues: true }, (host) => [
      cutOff(host),
      { away: () => away(host) },
      (t) =>
        Effect.gen(function* () {
          const session = host.session("session-1");
          yield* t.followed(2);
          say(session, itemOf(session), "second", "After.");
          end(session, itemOf(session));
          yield* t.settled(2);
          assert.deepEqual(shape(yield* t.projection), [
            { status: "cancelled", texts: ["Before."] },
            { status: "completed", texts: ["After."] },
          ]);
          assert.equal(host.sessions.size, 1);
          assert.equal(session.sends.length, 1);
        }),
    ]),
  );

  it.live("continues in a new session when lume no longer has the old one", () =>
    processes("restart-deleted", { continues: false }, (host) => [
      cutOff(host),
      {
        away: () => {
          host.sessions.delete("session-1");
          // The host names a new Session by how many it holds.
          host.add("unrelated");
        },
      },
      (t) =>
        Effect.gen(function* () {
          yield* t.send("TWO");
          const session = yield* asked(host, () => host.sessions.get("session-2"));
          const sent = yield* asked(host, () => session.sends[0]);
          assert.include(JSON.stringify(sent.input), "Before.");
          end(session, session.start(sent.key));
          assert.equal((yield* t.settled(2)).status, "completed");
        }),
    ]),
  );

  it.live("shows what a run did while T3 was closed on its own turn, once", () =>
    processes("restart-ended", { continues: true }, (host) => {
      const check = (t: Controls) =>
        Effect.gen(function* () {
          yield* t.settled(2);
          assert.deepEqual(shape(yield* t.projection), [
            { status: "cancelled", texts: ["Before.", "After."] },
            { status: "completed", texts: [] },
          ]);
          assert.equal(host.session().sends.length, 1);
        });
      return [cutOff(host), { away: () => finishAway(host) }, check, check];
    }),
  );

  it.live("Stop and a steer reach the run a restart goes on with", () =>
    processes("restart-controls", { continues: true }, (host) => [
      cutOff(host),
      (t) =>
        Effect.gen(function* () {
          const session = host.session();
          const run = yield* t.followed(2);
          yield* t.send("STEER", { type: "steer_active", targetRunId: run.id });
          yield* asked(host, () => session.sends[1]?.delivery === "steer");
          yield* t.orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`stop:${++seq}`),
            threadId,
            runId: run.id,
          });
          yield* asked(host, () => session.aborted.includes(session.sends[0]!.key));
          session.write((log) =>
            log.end(itemOf(session), { failure: { kind: "aborted", message: "Stopped" } } as never),
          );
          assert.equal((yield* t.settled(2)).status, "interrupted");
        }),
    ]),
  );

  it.live("shows what a run did meanwhile before the next message, without continuing", () =>
    processes("restart-ended-off", { continues: false }, (host) => [
      cutOff(host),
      { away: () => finishAway(host) },
      (t) =>
        Effect.gen(function* () {
          yield* t.send("TWO");
          const sent = yield* prompted(host, "TWO");
          const session = host.session();
          const item = session.start(sent.key);
          say(session, item, "third", "Second.");
          end(session, item);
          yield* t.settled(2);
          assert.deepEqual(shape(yield* t.projection), [
            { status: "cancelled", texts: ["Before.", "After."] },
            { status: "completed", texts: ["Second."] },
          ]);
        }),
    ]),
  );

  it.live("shows the rest of a wake that ran on over two restarts", () =>
    processes("restart-wake", { continues: false }, (host) => {
      let wake = "";
      const next = (ordinal: number, prompt: string, rest: string) => (t: Controls) =>
        Effect.gen(function* () {
          yield* t.send(prompt);
          const session = host.session();
          const sent = yield* prompted(host, prompt);
          end(session, session.start(sent.key));
          yield* t.settled(ordinal);
          yield* t.until(shows(rest));
        });
      return [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            end(session, session.start(sent.key));
            yield* t.settled(1);
            session.write((log) => {
              wake = log.send("Another client");
              log.start(wake);
              log.step(wake, "w1", ["Wake one."]);
            });
            yield* t.until(shows("Wake one."));
          }),
        { away: () => say(host.session(), wake, "w2", "Wake two.") },
        next(3, "TWO", "Wake two."),
        { away: () => say(host.session(), wake, "w3", "Wake three.") },
        (t) =>
          Effect.gen(function* () {
            yield* next(5, "THREE", "Wake three.")(t);
            end(host.session(), wake);
            yield* t.settled(6);
            assert.deepEqual(
              shape(yield* t.projection).map(({ texts }) => texts),
              [[], ["Wake one."], [], ["Wake two."], [], ["Wake three."]],
            );
          }),
      ];
    }),
  );

  it.live("shows a finished agent the next turn continues, and leaves the others", () =>
    processes("restart-agents", { continues: true }, (host) => {
      const TASK = { key: "kernel/start", from: "parent" };
      const answers = (child: TestLumeSession, task: string, reply: string, key = TASK.key) =>
        child.write((log) => {
          const item = log.send(task, { ...TASK, key });
          log.start(item);
          log.step(item, `c${item}`, [reply]);
          log.end(item);
        });
      const agents = (thread: OrchestrationV2ThreadProjection) =>
        thread.turnItems.flatMap((item) => (item.type === "subagent" ? [item] : []));
      return [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            const item = session.start(sent.key);
            const run = ["one", "two"].map((task) => ({ label: `Agent ${task}`, task }));
            session.write((log) => log.tool(item, "tool/1/a", "agent", { run }));
            for (const task of ["one", "two"]) {
              const child = host.add(`child-${task}`);
              session.bear(item, "tool/1/a", child.id);
              answers(child, task, `Answer ${task}.`);
            }
            session.write((log) => {
              log.settle(item, "tool/1/a", { status: "done", value: 1, text: "Started." });
              log.end(item);
            });
            yield* t.settled(1);
            yield* t.until((thread) =>
              agents(thread).filter(({ status }) => status === "completed").length === 2
                ? true
                : undefined,
            );
          }),
        (t) =>
          Effect.gen(function* () {
            yield* t.send("TWO");
            const session = host.session("session-1");
            const sent = yield* prompted(host, "TWO");
            const item = session.start(sent.key);
            const child = host.session("child-two");
            // The fixture's clock counts a log's entries: put this run after the Call.
            child.write((log) => {
              while (log.events.length < session.log.events.length * 4)
                log.mark("run.waiting", "none");
            });
            answers(child, "Now lint", "Lint is clean.", "kernel/own/2");
            session.write((log) => {
              log.tool(item, "tool/1/b", "agent", { run: [{ to: "9.1.a.2", task: "Now lint" }] });
              log.settle(item, "tool/1/b", { status: "done", value: 1, text: "Continued." });
              log.end(item);
            });
            yield* t.settled(2);
            const thread = yield* t.until((now) =>
              agents(now).some(({ result }) => result === "Lint is clean.") ? now : undefined,
            );
            const [first, second] = thread.runs;
            assert.deepEqual(
              agents(thread).map(({ runId, status, result }) => [runId, status, result]),
              [
                [first!.id, "completed", "Answer one."],
                [second!.id, "completed", "Lint is clean."],
              ],
            );
            const texts = (childThreadId: ThreadId) =>
              t.orchestrator
                .getThreadProjection(childThreadId)
                .pipe(
                  Effect.map(({ turnItems }) =>
                    turnItems.flatMap((shown) =>
                      shown.type === "assistant_message" ? [shown.text] : [],
                    ),
                  ),
                );
            const threads = agents(thread).map(({ childThreadId }) => childThreadId!);
            yield* threadWaits(t.orchestrator, threads[1]!).until(shows("Lint is clean."));
            assert.deepEqual(yield* Effect.forEach(threads, texts), [
              ["Answer one."],
              ["Answer two.", "Lint is clean."],
            ]);
          }),
      ];
    }),
  );

  /** Releases a job the agent waits on and a dev server, in the run of `item`. */
  const release = (session: TestLumeSession, item: string) =>
    session.write((log) => {
      log.tool(item, "job", "bash", { command: "make all" });
      log.release(item, "job");
      log.tool(item, "server", "bash", { command: "bun run dev", service: true });
      log.release(item, "server");
      log.detach(item, "server");
    });
  const listed = (thread: OrchestrationV2ThreadProjection) =>
    thread.providerThreads.flatMap(({ pendingBackgroundTasks }) =>
      (pendingBackgroundTasks ?? []).map(({ command }) => command),
    );
  const lists =
    (...commands: ReadonlyArray<string>) =>
    (thread: OrchestrationV2ThreadProjection) =>
      listed(thread).join() === commands.join() ? thread : undefined;
  const calls = (thread: OrchestrationV2ThreadProjection) =>
    thread.turnItems.flatMap((item) =>
      item.nativeItemRef?.nativeId?.startsWith("tool:") ? [item.status] : [],
    );
  /** Sends a message whose run ends with both still at work. */
  const leaveWork = (host: TestLumeHost) => (t: Controls) =>
    Effect.gen(function* () {
      yield* t.send("ONE");
      const sent = yield* prompted(host, "ONE");
      const session = host.session();
      const item = session.start(sent.key);
      release(session, item);
      end(session, item);
      yield* t.settled(1);
      yield* t.until(lists("make all", "bun run dev"));
    });
  /** The job ends and the agent answers its result, in a run of its own. */
  const finishJob = (session: TestLumeSession) => {
    const item = itemOf(session);
    session.write((log) => {
      log.settle(item, "job", { status: "done", value: 0, text: "Built." });
      const result = log.result(`${item}/job`);
      log.startLinked(result, item, "job");
      log.step(result, "told", ["The build passed."]);
      log.end(result);
    });
  };
  /** Stops the thread, and waits until lume was asked and T3 shows none of the work. */
  const stopWork = (host: TestLumeHost, t: Controls) =>
    Effect.gen(function* () {
      const { runs } = yield* t.projection;
      yield* t.orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`stop:${++seq}`),
        threadId,
        runId: runs.at(-1)!.id,
      });
      const session = host.session("session-1");
      yield* asked(host, () => session.stops.length === 1);
      session.write((log) => {
        for (const call of ["job", "server"])
          log.settle(itemOf(session), call, { status: "cancelled" });
      });
      yield* t.until((thread) =>
        lists()(thread) && !calls(thread).includes("running") ? true : undefined,
      );
    });

  it.live("keeps the work a turn left running, and tells the agent nothing of it", () =>
    processes("restart-work", { continues: true }, (host) => [
      leaveWork(host),
      (t) =>
        Effect.gen(function* () {
          const thread = yield* t.projection;
          assert.deepEqual(listed(thread), ["make all", "bun run dev"]);
          assert.deepEqual(calls(thread), ["running", "running"]);
          yield* t.send("TWO");
          const sent = yield* prompted(host, "TWO");
          assert.notInclude(JSON.stringify(sent.input), "cancelled");
          const session = host.session();
          end(session, session.start(sent.key));
          yield* t.settled(2);
          assert.deepEqual(shape(yield* t.projection), [
            { status: "completed", texts: [] },
            { status: "completed", texts: [] },
          ]);
          assert.deepEqual(listed(yield* t.projection), ["make all", "bun run dev"]);
        }),
    ]),
  );

  it.live("Stop reaches the work a turn left running, before any message", () =>
    processes("restart-work-stop", { continues: true }, (host) => [
      leaveWork(host),
      (t) => stopWork(host, t),
    ]),
  );

  it.live("Stop reaches work whose session T3 has let go", () =>
    processes("work-released-stop", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveWork(host)(t);
          yield* t.letGo;
          yield* stopWork(host, t);
        }),
    ]),
  );

  it.live.each(["Restart agent session", "settings change"] as const)(
    "%s mid-turn keeps lume's commands running and reachable by Stop",
    (cause) =>
      processes("close-running-session", { continues: true }, (host, _other, server) => [
        (t) =>
          Effect.gen(function* () {
            const retired = yield* Deferred.make<void>();
            if (cause === "settings change") server.retired = Deferred.await(retired);
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            release(session, session.start(sent.key));
            const running = yield* t.until(lists("make all", "bun run dev"));
            if (cause === "Restart agent session") {
              yield* t.orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`detach:${++seq}`),
                threadId,
                providerSessionId: running.providerSessions[0]!.id,
                reason: "client-requested",
              });
            } else {
              server.retired = Effect.never;
              yield* Deferred.succeed(retired, undefined);
            }
            yield* t.settled(1);
            const thread = yield* t.projection;
            assert.deepEqual(
              { calls: calls(thread), listed: listed(thread) },
              { calls: ["running", "running"], listed: ["make all", "bun run dev"] },
            );
            assert.isEmpty(session.stops);
            yield* t.stop;
            yield* asked(host, () => session.stops.length > 0);
            assert.lengthOf(session.stops, 1);
          }),
      ]),
  );

  it.live("follows the work after a restart, with nothing sent", () =>
    processes("restart-work-follow", { continues: true }, (host) => [
      leaveWork(host),
      (t) =>
        Effect.gen(function* () {
          const session = host.session();
          yield* asked(host, () => session.opened === 2);
          finishJob(session);
          const thread = yield* t.until((now) => shows("The build passed.")(now) && now);
          assert.deepEqual(listed(thread), ["bun run dev"]);
          assert.equal(session.sends.length, 1);
        }),
    ]),
  );

  it.live("shows how work ended while T3 was closed, and what the agent said to it", () =>
    processes("restart-work-ended", { continues: true }, (host) => [
      leaveWork(host),
      { away: () => finishJob(host.session()) },
      (t) =>
        Effect.gen(function* () {
          const thread = yield* t.until(lists("bun run dev"));
          assert.deepEqual(calls(thread), ["completed", "running"]);
          yield* t.until(shows("The build passed."));
          assert.deepEqual(shape(yield* t.projection), [
            { status: "completed", texts: ["The build passed."] },
          ]);
        }),
    ]),
  );

  it.live("goes on with a run that has work beside it", () =>
    processes("restart-running-work", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* cutOff(host)(t);
          release(host.session(), itemOf(host.session()));
          yield* t.until(lists("make all", "bun run dev"));
        }),
      (t) =>
        Effect.gen(function* () {
          const session = host.session();
          yield* t.followed(2);
          say(session, itemOf(session), "second", "After.");
          end(session, itemOf(session));
          yield* t.settled(2);
          const thread = yield* t.projection;
          assert.deepEqual(shape(thread), [
            { status: "cancelled", texts: ["Before."] },
            { status: "completed", texts: ["After."] },
          ]);
          assert.deepEqual(listed(thread), ["make all", "bun run dev"]);
          assert.equal(session.sends.length, 1);
        }),
    ]),
  );

  it.live("tells the agent its work was cancelled when the provider ends with T3", () =>
    processes("restart-work-lost", { continues: false, workEnds: true }, (host) => [
      leaveWork(host),
      (t) =>
        Effect.gen(function* () {
          assert.deepEqual(listed(yield* t.projection), []);
          assert.deepEqual(calls(yield* t.projection), ["cancelled", "cancelled"]);
          yield* t.send("TWO");
          const text = JSON.stringify((yield* prompted(host, "TWO")).input);
          assert.include(text, "this background work was cancelled");
          assert.include(text, "make all");
          assert.include(text, "bun run dev");
        }),
    ]),
  );

  /** Starts agent `child-one` from a turn that then ends, with the agent still at work. */
  const leaveAgent =
    (host: TestLumeHost, child: { item: string }, beside = false) =>
    (t: Controls) =>
      Effect.gen(function* () {
        yield* t.send("ONE");
        const sent = yield* prompted(host, "ONE");
        const session = host.session();
        const item = session.start(sent.key);
        if (beside) release(session, item);
        session.write((log) =>
          log.tool(item, "tool/1/a", "agent", { run: [{ label: "Agent one", task: "one" }] }),
        );
        const agent = host.add("child-one");
        session.bear(item, "tool/1/a", agent.id);
        agent.write((log) => {
          child.item = log.send("one", { key: "kernel/start", from: "parent" } as never);
          log.start(child.item);
        });
        session.write((log) => {
          log.settle(item, "tool/1/a", { status: "done", value: 1, text: "Started." });
          log.end(item);
        });
        yield* t.settled(1);
        yield* t.until((thread) => (agentStates(thread).join() === "running" ? true : undefined));
      });
  const agentStates = (thread: OrchestrationV2ThreadProjection) =>
    thread.turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : []));
  const agentAnswers = (host: TestLumeHost, child: { item: string }) =>
    host.session("child-one").write((log) => {
      log.step(child.item, "c1", ["Answer one."]);
      log.end(child.item);
    });

  it.live("shows the thread of an agent a background script starts after the reply ends", () =>
    processes("late-script-agent", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* t.send("ONE");
          const sent = yield* prompted(host, "ONE");
          const session = host.session();
          const item = session.start(sent.key);
          session.write((log) => {
            log.tool(item, "job", "script", { code: "run()" });
            log.release(item, "job");
            log.end(item);
          });
          assert.equal((yield* t.settled(1)).status, "completed");
          const agent = host.add("child-one");
          session.bear(item, "job", agent.id);
          agent.write((log) => {
            const task = log.send("one", { key: "kernel/start", from: session.id });
            log.start(task);
            log.step(task, "c1", ["Answer one."]);
            log.end(task);
          });
          const parent = yield* t.until((thread) =>
            agentStates(thread).join() === "completed" ? thread : undefined,
          );
          const id = parent.subagents[0]?.childThreadId;
          assert.isOk(id);
          const child = yield* t.orchestrator.getThreadProjection(id);
          assert.equal(child.thread.lineage.parentThreadId, threadId);
          assert.isTrue(child.messages.some((message) => message.text === "Answer one."));
          assert.isTrue(
            child.nodes.some((node) => node.kind === "root_turn" && node.status === "completed"),
          );
          assert.isDefined(shows("Answer one.")(child));
        }),
    ]),
  );

  it.live("catches up and sends after release with a missing completed child thread", () =>
    processes("missing-agent-thread", { continues: true }, (host, _other, server) => [
      (t) =>
        Effect.gen(function* () {
          const child = { item: "" };
          yield* leaveAgent(host, child)(t);
          agentAnswers(host, child);
          const parent = yield* t.until((thread) =>
            agentStates(thread).join() === "completed" ? thread : undefined,
          );
          const id = parent.subagents[0]?.childThreadId;
          assert.isOk(id);
          const before = yield* t.orchestrator.getThreadProjection(id);
          yield* t.letGo;
          yield* server.sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${id}`.pipe(
            Effect.orDie,
          );
          const session = host.session("session-1");
          session.write((log) => {
            const item = log.send("Another client");
            log.start(item);
            log.step(item, "away", ["Away answer."]);
            log.end(item);
          });
          yield* t.send("TWO");
          const sent = yield* prompted(host, "TWO");
          end(session, session.start(sent.key));
          assert.equal((yield* t.settled(3)).status, "completed");
          const after = yield* t.projection;
          assert.isDefined(shows("Away answer.")(after));
          assert.deepEqual(after.subagents, parent.subagents);
          const restored = yield* t.orchestrator.getThreadProjection(id);
          assert.deepEqual(restored.thread.lineage, before.thread.lineage);
          assert.deepEqual(restored.messages, before.messages);
          assert.deepEqual(restored.nodes, before.nodes);
          assert.deepEqual(restored.turnItems, before.turnItems);
        }),
    ]),
  );

  /** The parent's own run answers the agent's report, as lume runs it. */
  const parentAnswersReport = (host: TestLumeHost) => {
    const session = host.session("session-1");
    const own = itemOf(session);
    session.write((log) => {
      const result = log.result(`${own}/tool/1/a`);
      log.startLinked(result, own, "tool/1/a");
      log.step(result, "told", ["The agent finished."]);
      log.end(result);
    });
  };

  const DEVICES = [
    { name: "on the web", phone: false },
    { name: "on the phone", phone: true },
  ];
  /** Has the thread's running turn hand a task to an agent on `instanceId`, in a thread of its own. */
  const delegate = (t: Controls, instanceId: ProviderInstanceId) =>
    Effect.gen(function* () {
      const { runs } = yield* t.projection;
      const run = runs.at(-1)!;
      yield* t.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make(`delegate:${++seq}`),
        parentThreadId: threadId,
        parentRunId: run.id,
        parentNodeId: run.rootNodeId!,
        task: "DELEGATED",
        modelSelection: { ...modelSelection, instanceId },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
    });
  /** Ends run `item` as lume does once it took a Stop. */
  const endStopped = (session: TestLumeSession, item: string) =>
    session.write((log) =>
      log.end(item, { failure: { kind: "aborted", message: "Stopped.", retryable: false } }),
    );

  it.live.each([
    { name: "reopens the idle session", held: false, watch: false },
    { name: "leaves a held run alone", held: true, watch: false },
    { name: "includes the note about a stopped watch", held: false, watch: true },
    { name: "keeps held work even with a stopped watch note", held: true, watch: true },
  ])("Resume after Stop $name", ({ held, watch }) =>
    processes("lume-manual-resume", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* cutOff(host)(t);
          const session = host.session();
          if (watch) {
            const pr = { threadId, host: "github.com", repository: "example/project", number: 7 };
            yield* t.orchestrator.dispatch({
              type: "thread.pull-request.link",
              commandId: CommandId.make(`link:${++seq}`),
              ...pr,
              url: "https://github.com/example/project/pull/7",
              source: "agent",
            });
            yield* t.orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`watch:${++seq}`),
              ...pr,
              watching: true,
            });
          }
          yield* t.stop;
          yield* asked(host, () => session.aborted.length === 1);
          endStopped(session, itemOf(session));
          session.status = "idle";
          const stopped = yield* t.settled(1);
          assert.equal(stopped.status, "interrupted");
          if (watch) yield* t.stop;
          if (held) session.status = "held";
          else if (!watch) yield* t.letGo;
          yield* t.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`resume:${++seq}`),
            threadId,
            messageId: MessageId.make(`message:${seq}`),
            manualContinuationOfRunId: stopped.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          if (held) {
            yield* Effect.raceFirst(
              t.settled(2),
              Effect.promise(() => session.firstRecover),
            );
            assert.deepEqual(session.recovers, []);
            const errors = (yield* t.projection).turnItems.flatMap((item) =>
              item.type === "error" ? [item.failure.message] : [],
            );
            assert.include(errors.join(), "held run");
            assert.equal(session.sends.length, 1);
            return;
          }
          const next = yield* asked(host, () => session.sends[1]);
          assert.include(JSON.stringify(next.input), "Continue where you left off.");
          assert.notInclude(JSON.stringify(next.input), "ONE");
          if (watch)
            assert.include(JSON.stringify(next.input), "stopped watching these pull requests");
          const item = session.start(next.key);
          say(session, item, "second", "After.");
          end(session, item);
          assert.equal((yield* t.settled(2)).status, "completed");
          const thread = yield* t.projection;
          const userMessages = thread.messages.filter((message) => message.createdBy === "user");
          assert.deepEqual(
            userMessages.map((message) => message.text),
            ["ONE", ""],
          );
          assert.equal(userMessages[1]?.notification?.summary, "Resumed thread");
          assert.deepEqual(shape(thread), [
            { status: "interrupted", texts: ["Before."] },
            { status: "completed", texts: ["After."] },
          ]);
          assert.equal(session.sends.length, 2);
          assert.equal(host.sessions.size, 1);
        }),
    ]),
  );

  it.live("Stop during a reply ends that reply, and a second Stop the work beside it", () =>
    processes("stop-reply", { continues: true }, (host, other) => [
      (t) =>
        Effect.gen(function* () {
          yield* t.send("ONE");
          const sent = yield* prompted(host, "ONE");
          const session = host.session();
          const item = session.start(sent.key);
          release(session, item);
          session.write((log) => log.tool(item, "tool/1/a", "agent", { run: [{ task: "one" }] }));
          const agent = host.add("child-one");
          session.bear(item, "tool/1/a", agent.id);
          let task = "";
          agent.write((log) => {
            task = log.send("one", { key: "kernel/start", from: "parent" } as never);
            log.start(task);
          });
          session.write((log) =>
            log.settle(item, "tool/1/a", { status: "done", value: 1, text: "Started." }),
          );
          yield* t.until((thread) =>
            agentStates(thread).join() === "running" && lists("make all", "bun run dev")(thread)
              ? true
              : undefined,
          );
          yield* delegate(t, OTHER);
          const delegated = yield* prompted(other, "DELEGATED");
          other.session().start(delegated.key);
          yield* t.stop;
          yield* asked(host, () => session.aborted.length === 1);
          session.write((log) =>
            log.end(item, {
              failure: { kind: "aborted", message: "Stopped.", retryable: false },
            }),
          );
          const stopped = yield* t.until((thread) =>
            thread.runs[0]?.status === "interrupted" ? thread : undefined,
          );
          assert.deepEqual(listed(stopped), ["make all", "bun run dev"]);
          assert.deepEqual(agentStates(stopped), ["running", "running"]);
          assert.deepEqual([...session.stops, ...agent.stops, ...agent.aborted], []);

          agent.write((log) => {
            log.step(task, "c1", ["Answer one."]);
            log.end(task);
          });
          session.write((log) =>
            log.settle(item, "job", { status: "done", value: 0, text: "Built." }),
          );
          const later = yield* t.until((thread) =>
            agentStates(thread).join() === "completed,running"
              ? lists("bun run dev")(thread)
              : undefined,
          );
          assert.deepEqual(calls(later), ["completed", "running", "completed"]);
          yield* t.stop;
          yield* asked(host, () => session.stops.length === 1);
          yield* asked(other, () => other.session().stops.length === 1);
        }),
    ]),
  );

  it.live("Stop leaves the work alone when the reply ends just before it", () =>
    processes("stop-late", { continues: true }, (host, _other, server) => [
      (t) =>
        Effect.gen(function* () {
          yield* t.send("ONE");
          const sent = yield* prompted(host, "ONE");
          const session = host.session();
          const item = session.start(sent.key);
          release(session, item);
          yield* t.until(lists("make all", "bun run dev"));
          server.beforeInterrupt = Effect.suspend(() => {
            end(session, item);
            return t.settled(1);
          }).pipe(Effect.asVoid, Effect.orDie);
          yield* t.stop;
          yield* Deferred.await(server.interrupted);
          assert.deepEqual([...session.stops, ...session.aborted], []);
          // Sent on once T3 is done with the Stop.
          yield* t.send("TWO");
          yield* prompted(host, "TWO");
          const thread = yield* t.projection;
          assert.deepEqual(listed(thread), ["make all", "bun run dev"]);
          assert.deepEqual(calls(thread), ["running", "running"]);
        }),
    ]),
  );

  /** Leaves an agent at work beside a reply, whose next step T3 then fails to store. */
  const failReply =
    (host: TestLumeHost, server: Server, child: { item: string }) => (t: Controls) =>
      Effect.gen(function* () {
        yield* t.send("ONE");
        const sent = yield* prompted(host, "ONE");
        const session = host.session();
        const item = session.start(sent.key);
        session.write((log) =>
          log.tool(item, "tool/1/a", "agent", { run: [{ label: "Agent one", task: "one" }] }),
        );
        const agent = host.add("child-one");
        session.bear(item, "tool/1/a", agent.id);
        agent.write((log) => {
          child.item = log.send("one", { key: "kernel/start", from: "parent" } as never);
          log.start(child.item);
        });
        session.write((log) =>
          log.settle(item, "tool/1/a", { status: "done", value: 1, text: "Started." }),
        );
        yield* t.until((thread) => (agentStates(thread).join() === "running" ? true : undefined));
        release(session, item);
        yield* t.until(lists("make all", "bun run dev"));
        session.write((log) => log.tool(item, "late", "bash", { command: "make test" }));
        yield* t.until((thread) =>
          calls(thread).filter((status) => status === "running").length === 3 ? true : undefined,
        );
        yield* server.sql`
        CREATE TRIGGER fail_reply BEFORE INSERT ON orchestration_v2_projection_turn_items
        WHEN NEW.payload_json LIKE '%UNSTORED%'
        BEGIN SELECT RAISE(ABORT, 'The reply was not stored.'); END`.pipe(Effect.orDie);
        session.write((log) => {
          log.release(item, "late");
          log.tool(item, "tool/2/a", "bash", { command: "UNSTORED" });
        });
        return { session, item, agent };
      });

  it.live.each(["Stop", "completion", "completion during handoff"])(
    "%s still reaches a released call when T3 fails to store its first roster",
    (outcome) =>
      processes(`unstored-roster-${outcome}`, { continues: true }, (host, _other, server) => [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            const item = session.start(sent.key);
            session.write((log) => log.tool(item, "job", "bash", { command: "make all" }));
            yield* t.until((thread) => (calls(thread).includes("running") ? true : undefined));
            yield* server.sql`
            CREATE TRIGGER fail_roster BEFORE INSERT ON orchestration_events
            WHEN NEW.event_type = 'provider-thread.updated'
              AND json_array_length(NEW.payload_json, '$.pendingBackgroundTasks') > 0
            BEGIN SELECT RAISE(ABORT, 'The roster was not stored.'); END`.pipe(Effect.orDie);
            session.write((log) => log.release(item, "job"));
            yield* asked(host, () => session.aborted.length === 1);
            assert.deepEqual(session.stops, []);
            yield* server.sql`DROP TRIGGER fail_roster`.pipe(Effect.orDie);
            const complete = () =>
              session.write((log) =>
                log.settle(item, "job", { status: "done", value: 0, text: "Built." }),
              );
            if (outcome === "completion during handoff") server.onTakeover = complete;
            endStopped(session, item);
            assert.equal((yield* t.settled(1)).status, "failed");
            if (outcome !== "completion during handoff") {
              const thread = yield* t.projection;
              assert.deepEqual(calls(thread), ["running"]);
              assert.deepEqual(listed(thread), ["make all"]);
            }
            if (outcome === "Stop") {
              yield* t.stop;
              yield* asked(host, () => session.stops.length === 1);
            } else {
              if (outcome === "completion") complete();
              yield* t.until((now) =>
                calls(now).join() === "completed" ? lists()(now) : undefined,
              );
              assert.deepEqual(session.stops, []);
            }
          }),
      ]),
  );

  it.live("leaves an agent at work when T3 fails to store the reply beside it", () => {
    const child = { item: "" };
    return processes("unstored-reply", { continues: true }, (host, _other, server) => [
      (t) =>
        Effect.gen(function* () {
          const { session, item, agent } = yield* failReply(host, server, child)(t);
          yield* asked(host, () => session.aborted.length + session.stops.length > 0);
          assert.deepEqual([...session.stops, ...agent.stops], []);
          endStopped(session, item);
          assert.equal((yield* t.settled(1)).status, "failed");
          const thread = yield* t.projection;
          assert.deepEqual(agentStates(thread), ["running"]);
          assert.deepEqual(
            thread.turnItems.flatMap((row) =>
              row.type === "command_execution" ? [row.status] : [],
            ),
            ["running", "running", "running"],
          );
          assert.deepEqual(listed(thread), ["make all", "bun run dev", "make test"]);
          yield* t.stop;
          yield* asked(host, () => session.stops.length === 1);
          yield* t.until((p) => (lists()(p) && !calls(p).includes("running") ? true : undefined));
        }),
    ]);
  });

  it.live("leaves an agent at work when a message finds the reply before it still running", () => {
    const child = { item: "" };
    return processes("abandoned-reply", { continues: true }, (host, _other, server) => [
      (t) =>
        Effect.gen(function* () {
          server.beforeInterrupt = Effect.die("lume was away");
          const { session, item, agent } = yield* failReply(host, server, child)(t);
          assert.equal((yield* t.settled(1)).status, "failed");
          server.beforeInterrupt = Effect.void;
          yield* t.send("TWO");
          yield* asked(host, () => session.aborted.length + session.stops.length > 0);
          assert.deepEqual([...session.stops, ...agent.stops], []);
          endStopped(session, item);
          yield* prompted(host, "TWO");
          assert.deepEqual(agentStates(yield* t.projection), ["running"]);
        }),
    ]);
  });

  it.live("queues a delegated question while lume compacts with a focus", () =>
    processes("compact-question", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* t.send("ONE");
          const first = yield* prompted(host, "ONE");
          const session = host.session();
          end(session, session.start(first.key));
          yield* t.settled(1);
          session.compactReply = { status: "compacted", tokensBefore: 9_000, tokensAfter: 1_000 };
          session.compactHold = "running";
          yield* t.send("/compact keep the API");
          yield* asked(host, () => session.compactions.length === 1);
          yield* t.followed(2);
          const messageId = MessageId.make("message:delegated-task-question:child");
          yield* t.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("server:delegated-task-question:child"),
            threadId,
            messageId,
            text: "Which test should I run?",
            notification: {
              source: { kind: "delegated_task", taskIds: [NodeId.make("child")] },
              outcome: "updated",
              summary: "Delegated task has a question",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          const queued = (yield* t.projection).runs.find((run) => run.userMessageId === messageId);
          assert.equal(queued?.status, "queued");
        }),
    ]),
  );

  it.live.each(DEVICES)(
    "refuses Stop $name before recording an interrupt for a manual compaction",
    ({ phone }) =>
      processes("compact-reply-stop", { continues: true }, (host) => [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            end(session, session.start(sent.key));
            yield* t.settled(1);
            session.compactReply = { status: "compacted", tokensBefore: 9_000, tokensAfter: 1_000 };
            session.compactHold = "running";
            yield* t.send("/compact keep the API");
            yield* asked(host, () => session.compactions.length === 1);
            yield* t.followed(2);
            const stopped = yield* Effect.exit(phone ? t.stopOnPhone : t.stop);
            assert(Exit.isFailure(stopped));
            assert.match(
              userFacingDispatchErrorMessage(Cause.squash(stopped.cause)) ?? "",
              /compaction.*separately/,
            );
            const thread = yield* t.projection;
            assert.isFalse(thread.turnItems.some((item) => item.type === "run_interrupt_request"));
            assert.deepEqual(session.aborted, []);
            assert.deepEqual(session.stops, []);
          }),
      ]),
  );

  it.live.each(DEVICES)(
    "a delegated agent that Stop $name left at work reports back once it is done",
    ({ phone }) =>
      processes("stop-reply-delegate", { continues: true }, (host, other) => [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            const item = session.start(sent.key);
            yield* t.followed(1);
            yield* delegate(t, OTHER);
            const delegated = yield* prompted(other, "DELEGATED");
            const task = other.session().start(delegated.key);
            yield* phone ? t.stopOnPhone : t.stop;
            yield* asked(host, () => session.aborted.length === 1);
            endStopped(session, item);
            assert.equal((yield* t.settled(1)).status, "interrupted");
            // Sent on once T3 is done with the Stop, which so had its time to reach the agent.
            yield* t.send("TWO");
            const next = yield* prompted(host, "TWO");
            end(session, session.start(next.key));
            yield* t.settled(2);
            assert.deepEqual(agentStates(yield* t.projection), ["running"]);
            say(other.session(), task, "d1", "Delegated answer.");
            end(other.session(), task);
            const told = yield* asked(host, () => session.sends[2]);
            assert.include(JSON.stringify(told.input), "delegated");
            assert.deepEqual(agentStates(yield* t.projection), ["completed"]);
            assert.deepEqual([...other.session().stops, ...other.session().aborted], []);
          }),
      ]),
  );

  it.live.each(DEVICES)(
    "Stop everything $name also ends what a delegated lume agent left running mid-reply",
    ({ phone }) =>
      processes("stop-all-delegate", { continues: true }, (host) => [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            const item = session.start(sent.key);
            yield* t.followed(1);
            yield* delegate(t, LUME);
            const child = yield* asked(host, () => {
              const own = host.sessions.get("session-2");
              return own?.sends[0] && own;
            });
            const task = child.start(child.sends[0]!.key);
            release(child, task);
            end(session, item);
            yield* t.settled(1);
            yield* phone ? t.stopOnPhone : t.stop;
            yield* asked(host, () => child.stops.length === 1);
            assert.deepEqual(child.aborted, []);
            endStopped(child, task);
            yield* t.until((thread) =>
              agentStates(thread).join() === "interrupted" ? true : undefined,
            );
          }),
      ]),
  );

  it.live("lists an agent alone at work, and Stop on it ends all the session left", () => {
    const child = { item: "" };
    return processes("stop-agents-alone", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveAgent(host, child)(t);
          const background = t.orchestrator
            .getThreadShell(threadId)
            .pipe(Effect.map((shell) => shell?.pendingBackgroundTasks?.map(({ kind }) => kind)));
          assert.deepEqual(yield* background, ["subagent"]);
          const session = host.session("session-1");
          const agent = host.session("child-one");
          yield* t.stop;
          yield* asked(host, () => session.stops.length === 1);
          assert.deepEqual([...session.aborted, ...agent.stops], []);
          agent.write((log) =>
            log.end(child.item, {
              failure: { kind: "aborted", message: "Stopped.", retryable: false },
            }),
          );
          yield* t.until((thread) =>
            agentStates(thread).join() === "interrupted" ? true : undefined,
          );
          assert.deepEqual((yield* background) ?? [], []);
        }),
    ]);
  });

  it.live("follows an agent still at work after a restart, with nothing sent", () => {
    const child = { item: "" };
    return processes("restart-agent-follow", { continues: true }, (host) => [
      leaveAgent(host, child),
      (t) =>
        Effect.gen(function* () {
          yield* asked(host, () => host.session("session-1").opened === 2);
          agentAnswers(host, child);
          yield* t.until((thread) =>
            agentStates(thread).join() === "completed" ? true : undefined,
          );
          assert.equal(host.session("session-1").sends.length, 1);
        }),
    ]);
  });

  it.live("follows an agent whose session T3 has let go, with nothing sent", () => {
    const child = { item: "" };
    return processes("released-agent-follow", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveAgent(host, child)(t);
          yield* t.letGo;
          agentAnswers(host, child);
          yield* t.until((thread) =>
            agentStates(thread).join() === "completed" ? true : undefined,
          );
          assert.equal(host.session("session-1").sends.length, 1);
        }),
    ]);
  });

  /** Moves the thread to the other provider, which answers one message. */
  const moveAway = (other: TestLumeHost) => (t: Controls) =>
    Effect.gen(function* () {
      yield* t.send("AWAY", { type: "start_immediately" }, OTHER);
      const sent = yield* prompted(other, "AWAY");
      end(other.session(), other.session().start(sent.key));
      yield* t.settled(2);
    });

  it.live("follows an agent after a restart when the thread moved to another provider", () => {
    const child = { item: "" };
    return processes("moved-agent-follow", { continues: true }, (host, other) => [
      (t) => leaveAgent(host, child)(t).pipe(Effect.andThen(moveAway(other)(t))),
      (t) =>
        Effect.gen(function* () {
          yield* asked(host, () => host.session("session-1").opened === 2);
          agentAnswers(host, child);
          yield* t.until((thread) =>
            agentStates(thread).join() === "completed" ? true : undefined,
          );
        }),
    ]);
  });

  it.live("Stop shows an agent as running until lume, which the thread left, was reached", () => {
    const child = { item: "" };
    let away = true;
    return processes("moved-agent-stop", { continues: true }, (host, other) => [
      (t) => leaveAgent(host, child)(t).pipe(Effect.andThen(moveAway(other)(t))),
      {
        away: () => {
          host.refuseOpen = () => (away ? new Error("The host is starting.") : undefined);
        },
      },
      (t) =>
        Effect.gen(function* () {
          yield* t.stop;
          assert.deepEqual(agentStates(yield* t.projection), ["running"]);
          away = false;
          yield* asked(host, () => host.session("session-1").stops.length === 1);
          yield* t.until((thread) =>
            agentStates(thread).join() === "interrupted" ? true : undefined,
          );
        }),
    ]);
  });

  it.live("keeps work listed over a restart when the thread moved to another provider", () =>
    processes("moved-work", { continues: true }, (host, other) => [
      (t) => leaveWork(host)(t).pipe(Effect.andThen(moveAway(other)(t))),
      (t) =>
        Effect.gen(function* () {
          const thread = yield* t.projection;
          assert.deepEqual(listed(thread), ["make all", "bun run dev"]);
          assert.deepEqual(calls(thread), ["running", "running"]);
          yield* asked(host, () => host.session().opened === 2);
          finishJob(host.session());
          yield* t.until(lists("bun run dev"));
        }),
    ]),
  );

  it.live("follows an agent once lume answers again, when it was away as T3 started", () => {
    const child = { item: "" };
    return processes("restart-agent-retry", { continues: true }, (host) => [
      leaveAgent(host, child),
      { away: () => refuseOnce(host) },
      (t) =>
        Effect.gen(function* () {
          yield* asked(host, () => host.session("session-1").opened === 2);
          agentAnswers(host, child);
          yield* t.until((thread) =>
            agentStates(thread).join() === "completed" ? true : undefined,
          );
        }),
    ]);
  });

  it.live(
    "leaves T3's tools with the provider that replies when it follows lume's work again",
    () =>
      processes("moved-work-tools", { continues: true }, (host, other, server) => [
        (t) =>
          Effect.gen(function* () {
            yield* leaveWork(host)(t);
            yield* t.send("AWAY", { type: "start_immediately" }, OTHER);
            const away = yield* prompted(other, "AWAY");
            const item = other.session().start(away.key);
            yield* t.followed(2);
            assert.deepEqual(server.issued, [LUME, OTHER]);
            yield* t.letGo;
            finishJob(host.session());
            yield* t.until(lists("bun run dev"));
            assert.deepEqual(server.issued, [LUME, OTHER]);
            end(other.session(), item);
            yield* t.settled(2);
            yield* t.send("BACK");
            yield* prompted(host, "BACK");
            assert.deepEqual(server.issued, [LUME, OTHER, LUME]);
          }),
      ]),
  );

  /** Ends work `call` with no answer of lume's to it. */
  const endWork = (host: TestLumeHost, call: string) => (t: Controls) =>
    Effect.gen(function* () {
      const session = host.session("session-1");
      const before = listed(yield* t.projection).length;
      session.write((log) => log.settle(itemOf(session), call, { status: "cancelled" }));
      yield* t.until((thread) => (listed(thread).length < before ? true : undefined));
    });
  /** Until `instanceId`'s idle thread was written last, as T3 then takes it for the active one. */
  const lastWritten = (instanceId: ProviderInstanceId) => (t: Controls) =>
    t.until(({ thread, providerThreads }) =>
      providerThreads.some(
        (own) =>
          own.id === thread.activeProviderThreadId &&
          own.providerInstanceId === instanceId &&
          own.status === "idle",
      )
        ? true
        : undefined,
    );
  /** The thread goes on with the other provider and then lume; each is told once what it missed. */
  const catchesUp = (host: TestLumeHost, other: TestLumeHost) => (t: Controls) =>
    Effect.gen(function* () {
      const turn = Effect.fnUntraced(function* (on: TestLumeHost, ordinal: number, text: string) {
        const session = on.session("session-1");
        const before = session.sends.length;
        // T3 queues a message until the checkpoint of the run before it is stored.
        yield* t.until(({ runs }) =>
          runs.every(({ checkpointId }) => checkpointId !== null) ? true : undefined,
        );
        yield* t.send(text, { type: "start_immediately" }, on === host ? LUME : OTHER);
        const sent = yield* asked(on, () => session.sends[before]);
        end(session, session.start(sent.key));
        yield* t.settled(ordinal);
        const prompt = JSON.stringify(sent.input);
        return ["ONE", "AWAY", "BACK", "AGAIN", "HOME", "LAST"].filter((told) =>
          prompt.includes(told),
        );
      });
      assert.deepEqual(yield* turn(host, 3, "BACK"), ["AWAY", "BACK"]);
      assert.deepEqual(yield* turn(other, 4, "AGAIN"), ["BACK", "AGAIN"]);
      yield* lastWritten(OTHER)(t);
      yield* endWork(host, "job")(t);
      yield* lastWritten(LUME)(t);
      assert.deepEqual(yield* turn(host, 5, "HOME"), ["AGAIN", "HOME"]);
      assert.deepEqual(yield* turn(host, 6, "LAST"), ["LAST"]);
    });

  it.live("tells lume what it missed when its work ended while the thread was away", () =>
    processes("away-work-ended", { continues: true }, (host, other) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveWork(host)(t);
          yield* moveAway(other)(t);
          yield* lastWritten(OTHER)(t);
          yield* endWork(host, "server")(t);
          yield* lastWritten(LUME)(t);
          yield* catchesUp(host, other)(t);
        }),
    ]),
  );

  it.live("tells lume what it missed when T3 restarted while the thread was away", () =>
    processes("away-restarted", { continues: true }, (host, other) => [
      (t) =>
        leaveWork(host)(t).pipe(
          Effect.andThen(moveAway(other)(t)),
          Effect.andThen(lastWritten(OTHER)(t)),
        ),
      (t) =>
        Effect.gen(function* () {
          yield* asked(host, () => host.session().opened === 2);
          yield* lastWritten(LUME)(t);
          yield* catchesUp(host, other)(t);
        }),
    ]),
  );

  it.live("tells lume what it missed when its session was followed again meanwhile", () =>
    processes("away-followed", { continues: true }, (host, other) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveWork(host)(t);
          yield* moveAway(other)(t);
          yield* lastWritten(OTHER)(t);
          yield* t.letGo;
          yield* asked(host, () => host.session().opened === 2);
          yield* lastWritten(LUME)(t);
          yield* catchesUp(host, other)(t);
        }),
    ]),
  );

  /** Sends lume a message once T3 would start it at once; returns the prompt lume received. */
  const tell = Effect.fnUntraced(function* (
    host: TestLumeHost,
    t: Controls,
    text: string,
    more: { readonly freshContext?: true; readonly scheduledTaskId?: ScheduledTaskId } = {},
    to = threadId,
  ) {
    const waits = threadWaits(t.orchestrator, to);
    yield* waits.until(({ runs }) =>
      runs.every(({ checkpointId }) => checkpointId !== null) ? true : undefined,
    );
    yield* t.orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${++seq}`),
      threadId: to,
      messageId: MessageId.make(`message:${seq}`),
      text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      ...more,
    });
    const { session, sent } = yield* asked(host, () =>
      [...host.sessions.values()]
        .flatMap((session) => session.sends.map((sent) => ({ session, sent })))
        .find(({ sent }) => JSON.stringify(sent.input).includes(text)),
    );
    end(session, session.start(sent.key));
    yield* waits.until(({ runs }) =>
      runs.every(({ status }) => status === "completed") ? true : undefined,
    );
    const { content } = sent.input as unknown as { content: ReadonlyArray<{ text: string }> };
    return { prompt: content[0]!.text, session: session.id };
  });

  it.live("sends no summary to a thread that never left lume", () =>
    processes("stayed", { continues: true }, (host) => [
      (t) => leaveWork(host)(t),
      (t) =>
        Effect.gen(function* () {
          yield* asked(host, () => host.session().opened === 2);
          assert.equal((yield* tell(host, t, "TWO")).prompt, "TWO");
          yield* endWork(host, "server")(t);
          assert.equal((yield* tell(host, t, "THREE")).prompt, "THREE");
        }),
    ]),
  );

  it.live("sends no summary to a conversation started afresh after lume's work ended", () =>
    processes("away-cleared", { continues: true }, (host, other) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveWork(host)(t);
          yield* moveAway(other)(t);
          yield* lastWritten(OTHER)(t);
          yield* endWork(host, "server")(t);
          yield* endWork(host, "job")(t);
          yield* lastWritten(LUME)(t);
          const cleared = yield* tell(host, t, "CLEARED", { freshContext: true });
          assert.equal(cleared.prompt, "CLEARED");
          const next = yield* tell(host, t, "NEXT");
          assert.deepEqual(next, { prompt: "NEXT", session: cleared.session });
        }),
    ]),
  );

  it.live.each([
    { name: "on lume", moved: false },
    { name: "away", moved: true },
  ])("keeps to lume's first session when a scheduled run ran last, thread $name", ({ moved }) =>
    processes("scheduled-last", { continues: true }, (host, other) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveWork(host)(t);
          if (moved) yield* moveAway(other)(t);
          const scheduled = yield* tell(host, t, "SCHEDULED", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:nightly"),
          });
          assert.notInclude(scheduled.prompt, "ONE");
          assert.notEqual(scheduled.session, "session-1");
          yield* endWork(host, "server")(t);
          yield* t.until(({ thread, providerThreads }) =>
            providerThreads.some(
              (own) => own.id === thread.activeProviderThreadId && own.firstRunOrdinal === 1,
            )
              ? true
              : undefined,
          );
          const next = yield* tell(host, t, "NEXT");
          assert.equal(next.session, "session-1");
          if (!moved) assert.equal(next.prompt, "NEXT");
          const last = yield* tell(host, t, "LAST");
          assert.deepEqual(last, { prompt: "LAST", session: "session-1" });
        }),
    ]),
  );

  it.live("sends a fork the source's history once, and the source nothing", () =>
    processes("forked", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveWork(host)(t);
          const fork = ThreadId.make("thread:fork");
          yield* t.orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`fork:${++seq}`),
            sourceThreadId: threadId,
            targetThreadId: fork,
            sourcePoint: { type: "latest_stable" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* endWork(host, "server")(t);
          const first = yield* tell(host, t, "FORKED", {}, fork);
          assert.lengthOf(first.prompt.split("ONE"), 2);
          const next = yield* tell(host, t, "NEXT", {}, fork);
          assert.deepEqual(next, { prompt: "NEXT", session: first.session });
          const source = yield* tell(host, t, "SOURCE");
          assert.deepEqual(source, { prompt: "SOURCE", session: "session-1" });
        }),
    ]),
  );

  it.live("keeps lume's answer to its work for when the thread is back on lume", () =>
    processes("moved-work-answer", { continues: true }, (host, other) => [
      (t) => leaveWork(host)(t).pipe(Effect.andThen(moveAway(other)(t))),
      (t) =>
        Effect.gen(function* () {
          const session = host.session();
          // Once T3 shows the server ended, it has read the history that was there before.
          yield* asked(host, () => session.opened === 2);
          session.write((log) => log.settle(itemOf(session), "server", { status: "cancelled" }));
          yield* t.until(lists("make all"));
          finishJob(session);
          yield* t.until(lists());
          yield* t.send("MORE", { type: "start_immediately" }, OTHER);
          const more = yield* prompted(other, "MORE");
          end(other.session(), other.session().start(more.key));
          yield* t.settled(3);
          assert.equal(other.session().sends.length, 2);
          assert.lengthOf((yield* t.projection).runs, 3);
          yield* t.send("BACK");
          const back = yield* prompted(host, "BACK");
          end(session, session.start(back.key));
          yield* t.settled(4);
          yield* t.until(shows("The build passed."));
          yield* t.settled(5);
          assert.deepEqual(
            shape(yield* t.projection).map(({ texts }) => texts),
            [[], [], [], [], ["The build passed."]],
          );
        }),
    ]),
  );

  it.live("follows the work once lume's instance is back from a settings change", () =>
    processes("rebuilt-work", { continues: true }, (host, _other, server) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveWork(host)(t);
          server.rebuilding = true;
          yield* t.letGo;
          yield* Deferred.await(server.missed);
          server.rebuilding = false;
          yield* asked(host, () => host.session().opened === 2);
          finishJob(host.session());
          yield* t.until(lists("bun run dev"));
        }),
    ]),
  );

  it.live.each([
    { name: "on lume", moved: false },
    { name: "moved to another provider", moved: true },
  ])("ends the work of a session lume deleted, with the thread $name", ({ moved }) => {
    const child = { item: "" };
    return processes("deleted-work", { continues: true }, (host, other) => [
      (t) =>
        Effect.gen(function* () {
          yield* leaveAgent(host, child, true)(t);
          if (moved) yield* moveAway(other)(t);
        }),
      {
        away: () => {
          for (const id of ["session-1", "child-one"]) host.sessions.delete(id);
          host.add("unrelated");
        },
      },
      (t) =>
        Effect.gen(function* () {
          const thread = yield* t.until((now) =>
            lists()(now) && !calls(now).includes("running") ? now : undefined,
          );
          assert.deepEqual(agentStates(thread), ["interrupted"]);
          const { pendingBackgroundTasks } = (yield* t.orchestrator.getThreadShell(threadId))!;
          assert.deepEqual(pendingBackgroundTasks ?? [], []);
          yield* t.send("TWO");
          const session = yield* asked(host, () => host.sessions.get("session-2"));
          const sent = yield* asked(host, () => session.sends[0]);
          end(session, session.start(sent.key));
          assert.equal((yield* t.settled(moved ? 3 : 2)).status, "completed");
        }),
    ]);
  });

  it.live("shows an agent's report the parent answered while T3 was closed", () => {
    const child = { item: "" };
    return processes("restart-agent-report", { continues: true }, (host) => [
      leaveAgent(host, child),
      {
        away: () => {
          agentAnswers(host, child);
          parentAnswersReport(host);
        },
      },
      (t) =>
        Effect.gen(function* () {
          yield* t.until(shows("The agent finished."));
          assert.deepEqual(agentStates(yield* t.projection), ["completed"]);
          assert.equal(host.session("session-1").sends.length, 1);
        }),
    ]);
  });

  it.live.each(["completed", "interrupted"] as const)(
    "shows a run another client started while T3 was closed before the first new send (last run %s)",
    (status) => {
      let away: { item: string; startedAt: string; endedAt: string };
      return processes("restart-other-client", { continues: true }, (host, _other, server) => [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            const session = host.session();
            const item = session.start(sent.key);
            say(session, item, "a", "First answer.");
            if (status === "interrupted") endStopped(session, item);
            else end(session, item);
            assert.equal((yield* t.settled(1)).status, status);
          }),
        {
          away: () =>
            host.session().write((log) => {
              const item = log.send("Another client");
              const startedAt = log.start(item);
              log.step(item, "w1", ["Away answer."]);
              away = { item, startedAt, endedAt: log.end(item) };
            }),
        },
        (t) =>
          Effect.gen(function* () {
            const resuming = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            server.beforeResume = Deferred.succeed(resuming, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
            );
            const firstSend = yield* t
              .send("TWO")
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(resuming);
            const nextSend = yield* t
              .send("THREE")
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(firstSend);
            yield* Fiber.join(nextSend);
            const sent = yield* prompted(host, "TWO");
            const session = host.session();
            const item = session.start(sent.key);
            say(session, item, "a", "Second answer.");
            end(session, item);
            const next = yield* prompted(host, "THREE");
            const nextItem = session.start(next.key);
            say(session, nextItem, "a", "Third answer.");
            end(session, nextItem);
            yield* t.settled(4);
            const thread = yield* t.projection;
            assert.deepEqual(
              shape(thread).map(({ texts }) => texts),
              [["First answer."], ["Away answer."], ["Second answer."], ["Third answer."]],
            );
            const caughtUp = thread.providerTurns.filter(
              (turn) => turn.nativeTurnRef?.nativeId === away.item,
            );
            assert.lengthOf(caughtUp, 1);
            assert.equal(DateTime.formatIso(caughtUp[0]!.startedAt!), away.startedAt);
            assert.equal(DateTime.formatIso(caughtUp[0]!.completedAt!), away.endedAt);
            const oldAnswer = shows("Away answer.")(thread)!;
            assert.equal(DateTime.formatIso(oldAnswer.completedAt!), away.endedAt);
            const oldPrompt = thread.turnItems.find(
              (item) => item.type === "user_message" && item.text === "Another client",
            );
            assert.equal(DateTime.formatIso(oldPrompt!.startedAt!), away.startedAt);
            assert.isBelow(oldAnswer.ordinal, shows("Second answer.")(thread)!.ordinal);
            assert.lengthOf(session.sends, 3);
          }),
      ]);
    },
  );

  it.live.each(["reattach", "wake dispatch", "wake rejection"] as const)(
    "rejects a send when history catch-up fails at %s, then allows a retry",
    (phase) =>
      processes("restart-history-timeout", { continues: true }, (host, _other, server) => [
        (t) =>
          Effect.gen(function* () {
            yield* t.send("ONE");
            const sent = yield* prompted(host, "ONE");
            end(host.session(), host.session().start(sent.key));
            yield* t.settled(1);
          }),
        {
          away: () =>
            host.session().write((log) => {
              const item = log.send("Another client");
              log.start(item);
              log.step(item, "reply", ["Away answer."]);
              log.end(item);
            }),
        },
        (t) =>
          Effect.gen(function* () {
            const stalled = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const gate = Deferred.succeed(stalled, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
            if (phase === "reattach") server.beforeResume = gate;
            else server.beforeWakeDispatch = gate;
            if (phase === "wake rejection") {
              yield* server.sql`
                CREATE TRIGGER reject_wake BEFORE INSERT ON orchestration_v2_projection_messages
                WHEN json_extract(NEW.payload_json, '$.creationSource') = 'provider'
                BEGIN SELECT RAISE(ABORT, 'The wake was not stored.'); END
              `.pipe(Effect.orDie);
            }
            yield* Effect.gen(function* () {
              const sending = yield* t
                .send("TWO")
                .pipe(Effect.forkChild({ startImmediately: true }));
              yield* Deferred.await(stalled);
              const result =
                phase === "wake rejection"
                  ? yield* Deferred.succeed(release, undefined).pipe(
                      Effect.andThen(Fiber.await(sending)),
                    )
                  : yield* TestClock.adjust("30 seconds").pipe(
                      Effect.map(() => sending.pollUnsafe()),
                    );
              assert.isDefined(result);
              assert(Exit.isFailure(result!));
              assert.match(
                userFacingDispatchErrorMessage(Cause.squash(result.cause)) ?? "",
                /retry/i,
              );
            }).pipe(Effect.provide(TestClock.layer()));
            assert.lengthOf((yield* t.projection).runs, 1);
            assert.lengthOf(host.session().sends, 1);
            if (phase === "wake rejection") {
              yield* server.sql`DROP TRIGGER reject_wake`.pipe(Effect.orDie);
            }
            yield* Deferred.succeed(release, undefined);
            yield* t.send("TWO");
            const sent = yield* prompted(host, "TWO");
            const session = host.session();
            const item = session.start(sent.key);
            say(session, item, "reply", "Second answer.");
            end(session, item);
            yield* t.settled(3);
            const thread = yield* t.projection;
            assert.isBelow(
              shows("Away answer.")(thread)!.ordinal,
              shows("Second answer.")(thread)!.ordinal,
            );
          }),
      ]),
  );

  it.live("keeps a question lume still waits on answerable after a restart", () =>
    processes("restart-question", { continues: true }, (host) => [
      (t) =>
        Effect.gen(function* () {
          yield* t.send("ONE");
          const sent = yield* prompted(host, "ONE");
          const session = host.session();
          session.status = "running";
          session.ask(session.start(sent.key), "w1", QUESTION as never, "Deploy");
          yield* t.until((thread) =>
            questions(thread).join() === "pending:live" &&
            thread.providerThreads[0]?.status === "active"
              ? true
              : undefined,
          );
        }),
      (t) =>
        Effect.gen(function* () {
          const thread = yield* t.until((now) =>
            questions(now).join() === "pending:live" ? now : undefined,
          );
          assert.equal(thread.runs.at(-1)?.status, "running");
          assert.equal(host.session().sends.length, 1);
        }),
    ]),
  );
});
