import { assert, describe, it } from "@effect/vitest";
import type { Message, UserPart } from "@repo/data";
import { RemoteError } from "@repo/wire";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import {
  EnvironmentId,
  MessageId,
  type ProviderTurnId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import type {
  McpProviderSessionConfig,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderAdapterError } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  appThread,
  attemptIdOf,
  type Event,
  INSTANCE_ID,
  isTerminal,
  itemOf,
  layerTest,
  listedOnce,
  open,
  runtimePolicy,
  type Opened,
  runClock,
  runIdOf,
  savedImage,
  sendTurn,
  startTurn,
  THREAD_ID,
} from "./adapterHarness.testkit.ts";
import { makeLumeLink } from "./connection.ts";
import { lumeCall } from "./errors.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";
import { lumeUsageLimitAccounts } from "./usageLimits.ts";

/** Drops the connection and waits until the Session's transcript reaches T3 on the next one. */
const reconnect = Effect.fnUntraced(function* (host: TestLumeHost, opened: Opened, item: string) {
  yield* Effect.promise(() => host.dropConnection());
  host.session().write((log) => log.step(item, "c-after", ["After the gap"]));
  yield* opened.takeEvent(itemOf("assistant_message"));
});

const offerMcp = Effect.fnUntraced(function* (
  instance = "lume",
  authorization = "Bearer test",
  extra: Partial<McpProviderSessionConfig> = {},
) {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  yield* sessions.set({
    environmentId: EnvironmentId.make("environment-test"),
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make(instance),
    endpoint: "http://127.0.0.1:1/mcp",
    authorizationHeader: authorization,
    browserToolsAvailable: false,
    ...extra,
  });
});

const userTools = (...servers: McpProviderSessionTools["servers"]): McpProviderSessionTools => ({
  servers,
  disabledSkills: [],
  fingerprint: JSON.stringify(servers),
});
const DOCS: ResolvedMcpServer = {
  name: "docs",
  transport: {
    type: "http",
    url: "https://docs.test/mcp",
    headers: [{ name: "X-Key", value: "docs-secret", sensitive: true }],
  },
};
const FILES: ResolvedMcpServer = {
  name: "files",
  transport: {
    type: "stdio",
    command: "files-mcp",
    args: ["--root", "."],
    env: [{ name: "TOKEN", value: "files-secret", sensitive: true }],
  },
};
const T3_OFFERED = {
  transport: "http",
  url: "http://127.0.0.1:1/mcp",
  headers: { Authorization: "Bearer test" },
};
const DOCS_OFFERED = {
  transport: "http",
  url: "https://docs.test/mcp",
  headers: { "X-Key": "docs-secret" },
};
const FILES_OFFERED = {
  transport: "stdio",
  command: "files-mcp",
  args: ["--root", "."],
  env: { TOKEN: "files-secret" },
};
const offeredServers = (host: TestLumeHost) => host.extensionCalls.map(({ input }) => input);

/**
 * A T3 whose first turn a restart cuts off as `body` leaves it, and what the next T3 has stored of
 * it: `resume` opens the thread again with that.
 */
const cutOff = Effect.fnUntraced(function* (
  host: TestLumeHost,
  body: (opened: Opened) => Effect.Effect<ReadonlyArray<Event>, ProviderAdapterError>,
) {
  const [providerThread, events] = yield* Effect.gen(function* () {
    const opened = yield* open(host);
    return [opened.providerThread, yield* body(opened)] as const;
  }).pipe(Effect.scoped);
  const stored = events.flatMap((event) =>
    event.type === "provider_turn.updated" ? [event.providerTurn] : [],
  );
  const providerTurn = { ...stored.at(-1)!, status: "cancelled" as const };
  const cut = {
    appThread: yield* appThread(),
    threadId: THREAD_ID,
    runId: runIdOf(1),
    runOrdinal: 1,
    attemptId: attemptIdOf(1),
    rootNodeId: providerTurn.nodeId!,
    messageId: MessageId.make("message:lume:1"),
    providerTurn,
    items: events.flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : [])),
  };
  const resume = (changes: Partial<typeof cut> = {}) =>
    open(host, providerThread, {
      providerTurns: [providerTurn],
      cut: [{ ...cut, ...changes }],
    });
  return { providerThread, providerTurn, resume };
});
/** The turn T3 starts to go on after the restart. */
const CONTINUES = { restarts: runIdOf(1) };

describe("lume after T3 restarted", () => {
  /** A turn T3 stopped following before lume's answer to its send, if lume took it at all. */
  const unanswered = (host: TestLumeHost, admitted: boolean) =>
    cutOff(host, (opened) =>
      Effect.gen(function* () {
        const asked = Promise.withResolvers<void>();
        host.session().sendDrops = { admitted, drop: async () => asked.resolve() };
        yield* startTurn(opened);
        const started = yield* opened.takeUntil(({ type }) => type === "provider_turn.updated");
        yield* Effect.promise(() => asked.promise);
        return started;
      }),
    );

  it.effect.each([
    { name: "goes on with a message still queued in lume, and Stop withdraws it", turn: CONTINUES },
    // T3 leaves the source out when its message tells what else a restart cut.
    { name: "goes on with it when only the load named the run", turn: {} },
  ])("$name", ({ turn }) =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* (yield* unanswered(host, true)).resume();
      yield* startTurn(opened, 2, turn);
      const { providerTurn } = yield* opened.takeEvent(
        (event) => event.type === "provider_turn.updated",
      );
      assert.equal(host.session().sends.length, 1);
      yield* opened.runtime.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: providerTurn.id,
      });
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "interrupted");
      yield* Effect.promise(() => host.session().firstWithdraw);
      assert.deepEqual(host.session().aborted, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends the message to continue when lume never had the one cut off", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* (yield* unanswered(host, false)).resume();
      yield* sendTurn(host, opened, 2, CONTINUES);
      assert.equal(host.session().sends.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends nothing while lume cannot say whether it had the message", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* (yield* unanswered(host, false)).resume();
      host.session().refuseInbox = new RemoteError("unavailable", "The host is starting.");
      const failure = yield* startTurn(opened, 2, CONTINUES).pipe(Effect.flip);
      assert.match(String(failure.cause), /The host is starting/);
      assert.equal(host.session().sends.length, 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("follows a message sent again after a crash instead of sending it twice", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const { providerThread } = yield* unanswered(host, true);
      const session = host.session();
      const item = session.start(session.sends[0]!.key);
      const opened = yield* open(host, providerThread);
      session.write((log) => log.step(item, "reply", ["Answered"]));
      yield* startTurn(opened);
      session.write((log) => log.end(item));
      const events = yield* opened.takeUntil(isTerminal);
      assert.equal(events.findLast(itemOf("assistant_message"))?.turnItem.text, "Answered");
      assert.equal(session.sends.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("knows a turn stored before its key was derived by its run", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const stored = yield* cutOff(host, (opened) =>
        Effect.gen(function* () {
          yield* startTurn(opened);
          yield* Effect.promise(() => host.until(() => host.session().sends[0]));
          const session = host.session();
          const item = session.start(session.sends[0]!.key);
          session.write((log) => log.step(item, "first", ["Before."]));
          return yield* opened.takeUntil(itemOf("assistant_message", "completed"));
        }),
      );
      const session = host.session();
      session.write((log) => {
        log.step(session.sends[0]!.item, "second", ["After."]);
        log.end(session.sends[0]!.item);
      });
      const opened = yield* stored.resume({ attemptId: attemptIdOf(9) });
      const shown = yield* opened.takeEvent(itemOf("assistant_message", "completed"));
      assert.equal(shown.turnItem.text, "After.");
      assert.equal(shown.turnItem.runId, runIdOf(1));
      assert.equal(shown.turnItem.providerTurnId, stored.providerTurn.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

const steerWith = (
  opened: Opened,
  providerTurnId: ProviderTurnId,
  id: string,
  text = "Also this",
) =>
  opened.runtime.steerTurn({
    threadId: THREAD_ID,
    runId: runIdOf(1),
    providerThread: opened.providerThread,
    providerTurnId,
    message: {
      messageId: MessageId.make(id),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
  });

describe("lume writes after a reconnect", () => {
  it.effect("waits for the current replay before offering a missed turn for dispatch", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const { runtime, continuations } = yield* open(host);
      yield* runtime.awaitLiveHistory!;
      const session = host.session();
      const gate = Promise.withResolvers<void>();
      session.watchHold = gate.promise;
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()));
      yield* Effect.promise(() => host.dropConnection());
      yield* Effect.promise(() => session.unread());
      session.write((log) => {
        const item = log.send("While disconnected");
        log.start(item);
        log.step(item, "reply", ["Missed answer"]);
        log.end(item);
      });
      yield* Effect.promise(() => session.watched());
      const waiting = yield* runtime.awaitLiveHistory!.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      assert.isUndefined(waiting.pollUnsafe());
      gate.resolve();
      yield* Fiber.join(waiting);
      assert.equal(yield* Queue.size(continuations), 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a snapshot requested during reconnect waits for the resumed watch", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.step(item, "before", ["First"]));
      yield* opened.takeEvent(itemOf("assistant_message"));
      yield* Effect.promise(() => host.dropConnection());
      yield* Effect.promise(() => session.unread());
      session.write((log) => {
        log.step(item, "after", ["Second"]);
        log.end(item);
      });
      const snapshot = yield* opened.runtime.readThreadSnapshot({
        providerThread: opened.providerThread,
      });
      assert.deepEqual(
        snapshot.messages.map((m) => m.text),
        ["Hello lume", "FirstSecond"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("confirms an input lume admitted before the connection lost its answer by key", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const session = host.session();
      session.sendDrops = { admitted: true, drop: () => host.dropConnection() };
      const { key } = yield* sendTurn(host, opened);
      const item = session.start(key);
      session.write((log) => {
        log.step(item, "reply", ["Answered"]);
        log.end(item);
      });

      const ended = yield* opened.takeEvent(isTerminal);
      assert.equal(ended.status, "completed");
      assert.equal(session.sends.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("never sends again an input lume has no receipt for after the connection ended", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const session = host.session();
      let key = "";
      session.sendDrops = {
        admitted: false,
        drop: (sent) => {
          key = sent;
          return host.dropConnection();
        },
      };
      yield* startTurn(opened);

      const ended = yield* opened.takeEvent(isTerminal);
      assert.equal(ended.status, "failed");
      assert.match(ended.failure?.message ?? "", /has no record of this message.*send it again/);
      assert.isTrue(ended.promptDropped);
      assert.equal(session.sends.length, 0);

      // The disconnected request was still in flight. Its answer belongs to the thread even
      // though the receipt lookup raced admission. A second run bounds the check by event order.
      session.write((log) => {
        const late = log.send("Hello lume", { key, delivery: "queue" });
        log.start(late);
        log.step(late, "late", ["Admitted late"]);
        log.end(late);
        const next = log.send("Another client");
        log.start(next);
        log.step(next, "other", ["Next answer"]);
        log.end(next);
      });
      const offer = yield* Queue.take(opened.continuations);
      yield* sendTurn(host, opened, 2, { wake: offer.messageId as MessageId });
      const events = yield* opened.takeUntil(isTerminal);
      assert.equal(events.findLast(itemOf("assistant_message"))?.turnItem.text, "Admitted late");
      assert.deepEqual(events.filter(itemOf("user_message")), []);
      assert.equal(session.sends.length, 0, "adopting the result never sends again");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not say a message was dropped when lume could not be asked", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      host.session().sendDrops = {
        admitted: true,
        drop: () => {
          host.away = 1;
          return host.dropConnection();
        },
      };
      yield* startTurn(opened);
      const ended = yield* opened.takeEvent(isTerminal);
      assert.equal(ended.status, "failed");
      assert.match(ended.failure?.message ?? "", /check the thread before sending it again/);
      assert.isUndefined(ended.promptDropped);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers only the late completion from an unverified send during first catch-up", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const gate = Promise.withResolvers<void>();
      host.watchHold = gate.promise;
      const opened = yield* open(host);
      const session = host.session();
      let key = "";
      session.sendDrops = {
        admitted: false,
        drop: async (sent) => {
          key = sent;
          throw new RemoteError("invalid", "Unknown delivery");
        },
      };
      yield* startTurn(opened);
      const ended = yield* opened.takeEvent(isTerminal);
      assert.equal(ended.status, "failed");
      session.write((log) => {
        const old = log.send("Existing history");
        log.start(old);
        log.step(old, "old", ["Old answer"]);
        log.end(old);
        const late = log.send("Hello lume", { key, delivery: "queue" });
        log.start(late);
        log.step(late, "late", ["Late first answer"]);
        log.end(late);
        const live = log.send("Another client");
        log.start(live);
        log.step(live, "live", ["Live answer"]);
      });
      gate.resolve();
      const offer = yield* Queue.take(opened.continuations);
      yield* sendTurn(host, opened, 2, { wake: offer.messageId as MessageId });
      const events = yield* opened.takeUntil(itemOf("assistant_message"));
      assert.equal(
        events.findLast(itemOf("assistant_message"))?.turnItem.text,
        "Late first answer",
      );
      assert.deepEqual(events.filter(itemOf("user_message")), []);
      assert.equal(session.sends.length, 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a failed Stop before admission never confirms an interruption", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const parked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      host.session().sendDrops = {
        admitted: false,
        drop: async () => {
          parked.resolve();
          await release.promise;
          await host.dropConnection();
        },
      };
      yield* startTurn(opened);
      yield* Effect.promise(() => parked.promise);
      const started = yield* opened.takeEvent((event) => event.type === "provider_turn.updated");
      const stopping = yield* opened.runtime
        .interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: started.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => host.session().firstWithdraw);
      release.resolve();
      const ended = yield* opened.takeEvent(isTerminal);
      assert.equal(ended.status, "failed");
      assert.match(ended.failure?.message ?? "", /has no record of this message/);
      yield* Fiber.join(stopping);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("an explicit refusal stands without a receipt lookup", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const session = host.session();
      session.sendDrops = {
        admitted: false,
        drop: async () => {
          throw new RemoteError("refused", "Input refused by fixture");
        },
      };
      yield* startTurn(opened);
      const ended = yield* opened.takeEvent(isTerminal);
      assert.equal(ended.status, "failed");
      assert.match(ended.failure?.message ?? "", /Input refused by fixture/);
      assert.isFalse(ended.failure?.message?.includes("has no record"));
      assert.isTrue(ended.promptDropped);
      assert.equal(session.sends.length, 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops a running turn through the Client the link reconnected on", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      yield* reconnect(host, opened, item);

      const interrupting = yield* opened.runtime
        .interruptTurn({ providerThread: opened.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.forkScoped);
      assert.equal(yield* Effect.promise(() => session.firstAbort), key);
      session.write((log) =>
        log.end(item, { failure: { kind: "aborted", message: "Stopped.", retryable: false } }),
      );
      yield* Fiber.join(interrupting);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("applies a Stop asked for while the link was down once it reopens", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      host.away = 1;
      yield* Effect.promise(() => host.dropConnection());
      yield* Effect.promise(() => host.firstMiss);
      yield* runClock;

      const interrupting = yield* opened.runtime
        .interruptTurn({ providerThread: opened.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.forkScoped);
      assert.equal(yield* Effect.promise(() => session.firstAbort), key);
      session.write((log) =>
        log.end(item, { failure: { kind: "aborted", message: "Stopped.", retryable: false } }),
      );
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "interrupted");
      yield* Fiber.join(interrupting);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  /** Waits until lume refused a Stop, then starts the user's next turn before it is asked again. */
  const nextTurnMeanwhile = (host: TestLumeHost, opened: Opened, ends: Effect.Effect<unknown>) =>
    Effect.gen(function* () {
      const session = host.session();
      yield* Effect.promise(() => host.until(() => session.stopRefusals === 0));
      yield* ends;
      const { key } = yield* sendTurn(host, opened, 3);
      session.start(key);
      yield* TestClock.adjust("1 second");
      // It takes more round trips than the Stop would.
      yield* opened.runtime.readThreadSnapshot({ providerThread: opened.providerThread });
      return session;
    });

  it.effect("a Stop of background work asked again leaves the next message's run alone", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.tool(item, "job", "bash", { command: "make all" });
        log.release(item, "job");
        log.end(item);
      });
      yield* opened.takeEvent(isTerminal);
      session.stopRefusals = 1;
      yield* opened.runtime
        .interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: providerTurn.id,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.ignore, Effect.forkScoped);
      yield* nextTurnMeanwhile(host, opened, Effect.void);
      assert.deepEqual(session.stops, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a Stop of a wake asked again leaves the next message's run alone", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const session = host.session();
      const { key } = yield* sendTurn(host, opened);
      const first = session.start(key);
      session.write((log) => log.end(first));
      yield* opened.takeEvent(isTerminal);
      let wake = "";
      session.write((log) => {
        wake = log.send("Another client");
        log.start(wake);
      });
      const offer = yield* Queue.take(opened.continuations);
      const { providerTurn } = yield* sendTurn(host, opened, 2, {
        wake: offer.messageId as MessageId,
      });
      session.stopRefusals = 1;
      yield* opened.runtime
        .interruptTurn({ providerThread: opened.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.forkScoped);
      yield* nextTurnMeanwhile(
        host,
        opened,
        Effect.suspend(() => {
          session.write((log) => log.end(wake));
          return opened.takeEvent(isTerminal);
        }),
      );
      assert.deepEqual(session.aborted, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      name: "completes a steer lume admitted before the connection ended",
      admitted: true,
      drop: (host: TestLumeHost) => host.dropConnection(),
      status: "completed",
    },
    {
      name: "completes a steer lume admitted once the host can be asked again",
      admitted: true,
      drop: async (host: TestLumeHost) => {
        host.away = 1;
        await host.dropConnection();
      },
      status: "completed",
    },
    {
      name: "declines a steer lost with the connection, which T3 queues as the next message",
      admitted: false,
      drop: (host: TestLumeHost) => host.dropConnection(),
      status: "ProviderAdapterSteerDeclinedError",
    },
    {
      name: "declines a steer lume refuses",
      admitted: false,
      drop: async () => {
        throw new RemoteError("refused", "Input refused by fixture");
      },
      status: "ProviderAdapterSteerDeclinedError",
    },
  ])("$name", ({ admitted, drop, status }) =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      session.start(key);
      yield* runClock;
      session.sendDrops = { admitted, drop: () => drop(host) };
      const steered = yield* opened.runtime
        .steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run:lume:1"),
          providerThread: opened.providerThread,
          providerTurnId: providerTurn.id,
          message: {
            messageId: MessageId.make("message:steer"),
            text: "Also do this",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.result);
      if (steered._tag === "Failure") assert.equal(steered.failure._tag, status);
      else {
        const isSteer = (event: Event): event is Extract<Event, { type: "steer.updated" }> =>
          event.type === "steer.updated";
        assert.equal((yield* opened.takeEvent(isSteer)).status, "pending");
        assert.equal((yield* opened.takeEvent(isSteer)).status, status);
      }
      assert.equal(session.sends.length, admitted ? 2 : 1, "never sent again");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives up on a steer lume never answers once its turn has ended", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      yield* runClock;
      session.sendDrops = { admitted: true, drop: async () => {} };
      const steering = yield* steerWith(opened, providerTurn.id, "message:unanswered").pipe(
        Effect.forkScoped,
      );
      yield* Effect.promise(() => host.until(() => session.sends.length === 2));
      session.write((log) => log.end(item));
      yield* Fiber.join(steering);
      const updates = yield* opened.takeUntil(
        (event) => event.type === "steer.updated" && event.status !== "pending",
      );
      assert.propertyVal(updates.at(-1), "status", "cancelled");
      assert.lengthOf(session.sends, 2, "never sent again");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["Also this", "/skill:teach joins"])(
    "declines a steer sent while lume is away, which T3 queues as the next message: %s",
    (text) =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { key, providerTurn } = yield* sendTurn(host, opened);
        const session = host.session();
        session.start(key);
        host.away = Number.POSITIVE_INFINITY;
        yield* Effect.promise(() => host.dropConnection());
        yield* Effect.promise(() => host.firstMiss);
        const error = yield* Effect.flip(steerWith(opened, providerTurn.id, "message:away", text));
        assert.equal(error._tag, "ProviderAdapterSteerDeclinedError");
        assert.lengthOf(session.sends, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("aborts on the next Client when the connection ends before the abort is answered", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.abortDrops = () => host.dropConnection();
      yield* runClock;

      const interrupting = yield* opened.runtime
        .interruptTurn({ providerThread: opened.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.forkScoped);
      assert.equal(yield* Effect.promise(() => session.firstAbort), key);
      session.write((log) =>
        log.end(item, { failure: { kind: "aborted", message: "Stopped.", retryable: false } }),
      );
      yield* Fiber.join(interrupting);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not replay the draft selection on reconnect", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const model = {
        instanceId: INSTANCE_ID,
        model: "acme/other",
        options: [{ id: "role", value: "coder" }],
      };
      const { key } = yield* sendTurn(host, opened, 1, { model });
      const item = host.session().start(key);
      yield* reconnect(host, opened, item);
      host.session().write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);

      yield* sendTurn(host, opened, 2, { model });
      assert.equal(host.selects.length, 1);
      assert.deepEqual(host.selects.at(-1), {
        session: "session-1",
        model: "acme/other",
        role: "coder",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("waits for a host that is still starting before it gives up a thread's Session", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const { providerThread } = yield* open(host).pipe(Effect.scoped);
      yield* runClock;
      let starting = 6;
      host.refuseOpen = () =>
        starting-- > 0 ? new RemoteError("unavailable", "The host is starting.") : undefined;
      const opened = yield* open(host, providerThread);
      assert.equal(opened.providerThread.nativeThreadRef?.nativeId, "session-1");

      host.refuseOpen = () => new RemoteError("unavailable", "The host is starting.");
      const opens = host.opens.length;
      yield* open(host, providerThread).pipe(Effect.flip);
      assert.equal(host.opens.length, opens + 21);

      host.refuseOpen = () => new RemoteError("deleted", "Session deleted.");
      yield* open(host, providerThread).pipe(Effect.flip);
      assert.equal(host.opens.length, opens + 22);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Live, as the link waits before its next connect on a clock of its own.
  it.live("waits for a host that is away before it gives up a thread's Session", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const { providerThread } = yield* open(host).pipe(Effect.scoped);
      host.away = 1;
      const opened = yield* open(host, providerThread);
      assert.equal(opened.providerThread.nativeThreadRef?.nativeId, "session-1");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers T3's tools again once the thread is back from another provider", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      yield* offerMcp("other", "Bearer other");
      const { runtime, providerThread } = yield* open(host);
      assert.deepEqual(host.extensionCalls, []);
      const load = runtime.resumeThread({ threadId: THREAD_ID, providerThread });
      yield* load;
      assert.deepEqual(host.extensionCalls, []);
      yield* offerMcp();
      yield* load;
      yield* load;
      assert.equal(host.extensionCalls.length, 1);
      assert.include(JSON.stringify(host.extensionCalls[0]!.input), "Bearer test");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives a new Client T3's MCP server for the Session again", () =>
    Effect.gen(function* () {
      yield* offerMcp();
      const host = new TestLumeHost();
      const opened = yield* open(host);
      assert.equal(host.extensionCalls.length, 1);
      const { key } = yield* sendTurn(host, opened);
      yield* reconnect(host, opened, host.session().start(key));
      yield* Effect.promise(() => host.extensionCallsReach(2));
      assert.deepEqual(
        host.extensionCalls.map((call) => call.operation),
        ["clientServers", "clientServers"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers the user's servers beside T3's, all of them again to a new Client", () =>
    Effect.gen(function* () {
      yield* offerMcp("lume", "Bearer test", { tools: userTools(DOCS, FILES) });
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const all = {
        servers: { docs: DOCS_OFFERED, files: FILES_OFFERED, "t3-code": T3_OFFERED },
      };
      assert.deepEqual(offeredServers(host), [all]);
      yield* reconnect(host, opened, host.session().start(key));
      yield* Effect.promise(() => host.extensionCallsReach(2));
      assert.deepEqual(offeredServers(host), [all, all]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers command servers at the address T3 starts them from", () =>
    Effect.gen(function* () {
      const hosts: Array<unknown> = [];
      yield* offerMcp("lume", "Bearer test", {
        tools: userTools(FILES),
        relayCommands: (session, commandHost) => {
          hosts.push(commandHost);
          return Effect.succeed({ ...session, tools: userTools({ ...DOCS, name: FILES.name }) });
        },
      });
      const host = new TestLumeHost();
      yield* open(host);
      assert.deepEqual(offeredServers(host), [
        { servers: { files: DOCS_OFFERED, "t3-code": T3_OFFERED } },
      ]);
      assert.deepEqual(hosts, [{ agent: "lume", cwd: "/workspace", environment: {} }]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers changed servers with the next message, also while background work runs", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      let configured = userTools(DOCS);
      yield* offerMcp("lume", "Bearer test", {
        tools: configured,
        refreshGatewayTools: () =>
          Effect.gen(function* () {
            const updated = { ...(yield* sessions.read(THREAD_ID))!, tools: configured };
            yield* sessions.set(updated);
            return updated;
          }),
      });
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const turn = Effect.fnUntraced(function* (ordinal: number, background = false) {
        const { key } = yield* sendTurn(host, opened, ordinal);
        const item = host.session().start(key);
        host.session().write((log) => {
          if (background) {
            log.tool(item, "t1", "call_mcp", { tool: "docs/build" });
            log.release(item, "t1");
          }
          log.end(item);
        });
        yield* opened.takeEvent(isTerminal);
      });
      yield* turn(1, true);
      configured = userTools(FILES);
      yield* turn(2);
      yield* turn(3);
      assert.deepEqual(offeredServers(host).slice(1), [
        { servers: { files: FILES_OFFERED, "t3-code": T3_OFFERED } },
      ]);

      configured = userTools();
      yield* turn(4);
      assert.deepEqual(offeredServers(host).slice(2), [{ servers: { "t3-code": T3_OFFERED } }]);

      // A set lume took only in part has replaced the one before, which is offered again.
      host.extensionReply = { servers: [{ id: "docs", reason: "Not reachable." }] };
      configured = userTools(DOCS);
      yield* turn(5);
      host.extensionReply = { servers: [] };
      configured = userTools();
      yield* turn(6);
      assert.deepEqual(offeredServers(host).slice(3), [
        { servers: { docs: DOCS_OFFERED, "t3-code": T3_OFFERED } },
        { servers: { "t3-code": T3_OFFERED } },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends no message whose servers were still being given when T3 stopped its turn", () =>
    Effect.gen(function* () {
      yield* offerMcp("lume", "Bearer test", { tools: userTools(DOCS) });
      const host = new TestLumeHost();
      // A server lume left out is given again before each message.
      host.extensionReply = { servers: [{ id: "docs", reason: "Not reachable." }] };
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      host.session().start(key);
      const answered = Promise.withResolvers<void>();
      host.extensionHold = answered.promise;
      const given = host.extensionCalls.length;
      const steering = yield* steerWith(opened, providerTurn.id, "message:late").pipe(
        Effect.flip,
        Effect.forkScoped,
      );
      yield* Effect.promise(() => host.extensionCallsReach(given + 1));
      yield* opened.runtime
        .interruptTurn({ providerThread: opened.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.forkScoped);
      assert.equal(yield* Effect.promise(() => host.session().firstAbort), key);
      answered.resolve();
      assert.equal((yield* Fiber.join(steering))._tag, "ProviderAdapterSteerDeclinedError");
      assert.equal(host.session().sends.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("declines a message whose servers lume never answered for once its turn ended", () =>
    Effect.gen(function* () {
      yield* offerMcp("lume", "Bearer test", { tools: userTools(DOCS) });
      const host = new TestLumeHost();
      host.extensionReply = { servers: [{ id: "docs", reason: "Not reachable." }] };
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      host.extensionHold = new Promise(() => undefined);
      const given = host.extensionCalls.length;
      const steering = yield* steerWith(opened, providerTurn.id, "message:late").pipe(
        Effect.flip,
        Effect.forkScoped,
      );
      yield* Effect.promise(() => host.extensionCallsReach(given + 1));
      // Until lume has it, T3 must know to deliver it again.
      const { status } = yield* opened.takeEvent(
        (event): event is Extract<Event, { type: "steer.updated" }> =>
          event.type === "steer.updated",
      );
      assert.equal(status, "pending");
      session.write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);
      assert.equal((yield* Fiber.join(steering))._tag, "ProviderAdapterSteerDeclinedError");
      const after = yield* Effect.flip(steerWith(opened, providerTurn.id, "message:after"));
      assert.equal(after._tag, "ProviderAdapterSteerDeclinedError");

      host.extensionHold = undefined;
      yield* sendTurn(host, opened, 2);
      assert.equal(session.sends.length, 2);
      assert.equal(host.extensionCalls.length, given + 2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives changed servers before a message that joins the running turn", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      let configured = userTools(DOCS);
      yield* offerMcp("lume", "Bearer test", {
        tools: configured,
        refreshGatewayTools: () =>
          Effect.gen(function* () {
            const updated = { ...(yield* sessions.read(THREAD_ID))!, tools: configured };
            yield* sessions.set(updated);
            return updated;
          }),
      });
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const session = host.session();
      const { key, providerTurn } = yield* sendTurn(host, opened);
      session.start(key);
      const steer = (id: string) => steerWith(opened, providerTurn.id, id);
      yield* steer("message:unchanged");
      assert.equal(host.extensionCalls.length, 1);

      configured = userTools();
      host.extensionReply = { servers: [{ id: "t3-code", reason: "Not reachable." }] };
      const answered = Promise.withResolvers<void>();
      host.extensionHold = answered.promise;
      const steering = yield* steer("message:changed").pipe(Effect.forkScoped);
      yield* Effect.promise(() => host.extensionCallsReach(2));
      const early = yield* Effect.promise(() => host.until(() => session.sends.length > 2)).pipe(
        Effect.timeoutOption("100 millis"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isNone(early));
      answered.resolve();
      yield* Fiber.join(steering);
      assert.equal(session.sends.length, 3);
      assert.deepEqual(offeredServers(host).at(-1), { servers: { "t3-code": T3_OFFERED } });
      const { turnItem } = yield* opened.takeEvent(itemOf("system_notice"));
      assert.include(turnItem.message, "t3-code");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "gives changed servers before a message with an image, and stops only its command",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        let configured = userTools(DOCS);
        yield* offerMcp("lume", "Bearer test", {
          tools: configured,
          refreshGatewayTools: () =>
            Effect.gen(function* () {
              const updated = { ...(yield* sessions.read(THREAD_ID))!, tools: configured };
              yield* sessions.set(updated);
              return updated;
            }),
        });
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const session = host.session();
        const first = session.start((yield* sendTurn(host, opened)).key);
        session.write((log) => log.end(first));
        yield* opened.takeEvent(isTerminal);

        configured = userTools(FILES);
        const answered = Promise.withResolvers<void>();
        host.extensionHold = answered.promise;
        const image = yield* savedImage("shot", 3);
        const sending = yield* sendTurn(host, opened, 2, { attachments: [image] }).pipe(
          Effect.forkScoped,
        );
        yield* Effect.promise(() => host.extensionCallsReach(2));
        // A send that did not wait for lume's answer would arrive in this time.
        const early = yield* Effect.promise(() => host.until(() => session.sends.length > 1)).pipe(
          Effect.timeoutOption("100 millis"),
          TestClock.withLive,
        );
        assert.isTrue(Option.isNone(early));
        answered.resolve();
        const { key } = yield* Fiber.join(sending);
        assert.deepEqual(offeredServers(host).at(-1), {
          servers: { files: FILES_OFFERED, "t3-code": T3_OFFERED },
        });
        const { content } = session.sends[1]!.input as Message;
        assert.deepEqual(
          (content as ReadonlyArray<UserPart>).map((part) => part.type),
          ["text", "image", "text"],
        );

        const item = session.start(key);
        session.write((log) => log.tool(item, "t1", "bash", { command: "sleep 45" }));
        const { turnItem } = yield* opened.takeEvent(itemOf("command_execution", "running"));
        yield* opened.runtime.stopTask!({
          providerThread: opened.providerThread,
          taskId: turnItem.nativeItemRef!.nativeId!,
        });
        yield* opened.takeEvent(itemOf("command_execution", "interrupted"));
        session.write((log) => log.end(item));
        assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
        assert.equal(host.extensionCalls.length, 2);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("brings output, servers, quota and a command's Stop back on the new Client", () =>
    Effect.gen(function* () {
      yield* offerMcp("lume", "Bearer test", { tools: userTools(DOCS) });
      const host = new TestLumeHost();
      const quota = (usedFraction: number) => {
        host.accounts = [
          {
            topic: "accounts",
            key: "account:a",
            value: {
              accountId: "a",
              label: "Work",
              provider: "openai",
              quota: { status: "ok", windows: [{ id: "short", usedFraction }] },
            },
          },
        ];
      };
      quota(0.31);
      // eslint-disable-next-line require-yield -- nothing changes while the connection lasts.
      host.accountWatch = async function* ({ signal }) {
        await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
      };
      const opened = yield* open(host);
      const usedReaches = (percent: number) =>
        listedOnce(
          opened.connection,
          ({ accounts }) =>
            accounts !== undefined &&
            lumeUsageLimitAccounts(accounts, undefined)[0]?.usageLimits.windows[0]?.usedPercent ===
              percent,
        );
      yield* usedReaches(31);

      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.tool(item, "t1", "bash", { command: "make" }));
      const { turnItem } = yield* opened.takeEvent(itemOf("command_execution", "running"));
      const nextOutput = opened.takeEvent(
        (event): event is Extract<Event, { type: "command_output.delta" }> =>
          event.type === "command_output.delta",
      );
      session.print(item, "t1", "before\n");
      assert.equal((yield* nextOutput).chunk, "before\n");

      quota(0.42);
      yield* Effect.promise(() => host.dropConnection());
      session.print(item, "t1", "during\n", false);
      assert.equal((yield* nextOutput).chunk, "during\n");
      yield* usedReaches(42);
      yield* Effect.promise(() => host.extensionCallsReach(2));
      const [before, after] = offeredServers(host);
      assert.deepEqual(after, before);

      yield* opened.runtime.stopTask!({
        providerThread: opened.providerThread,
        taskId: turnItem.nativeItemRef!.nativeId!,
      });
      yield* opened.takeEvent(itemOf("command_execution", "interrupted"));
      assert.deepEqual([session.stops, session.aborted], [[], []]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers the servers to the Session that replaces the thread's", () =>
    Effect.gen(function* () {
      yield* offerMcp();
      const host = new TestLumeHost();
      const opened = yield* open(host);
      yield* opened.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: { instanceId: INSTANCE_ID, model: "default" },
        runtimePolicy,
        existingProviderThread: opened.providerThread,
        forceNewNativeThread: true,
      });
      assert.deepEqual(
        host.extensionCalls.map(({ session }) => session),
        ["session-1", "session-2"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("projects and closes while lume has not answered the MCP re-offer", () =>
    Effect.gen(function* () {
      yield* offerMcp();
      const host = new TestLumeHost();
      yield* Effect.gen(function* () {
        const opened = yield* open(host);
        host.extensionHold = new Promise<void>(() => undefined);
        const { key } = yield* sendTurn(host, opened);
        yield* reconnect(host, opened, host.session().start(key));
        yield* Effect.promise(() => host.extensionCallsReach(2));
      }).pipe(Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tells the thread once which servers lume left out, never in lume's own words", () =>
    Effect.gen(function* () {
      yield* offerMcp("lume", "Bearer test", { tools: userTools(DOCS, FILES) });
      const host = new TestLumeHost();
      const refusal = {
        servers: [
          { id: "docs", reason: "The host configures a server with this id." },
          { id: "files", reason: "spawn failed with TOKEN=files-secret" },
          { id: "t3-code", served: true },
        ],
      };
      host.extensionReply = refusal;
      const opened = yield* open(host);
      const notices = Effect.fnUntraced(function* (ordinal: number) {
        yield* startTurn(opened, ordinal);
        const { key } = yield* Effect.promise(() =>
          host.until(() => host.session().sends[ordinal - 1]),
        );
        const item = host.session().start(key!);
        host.session().write((log) => log.end(item));
        const events = yield* opened.takeUntil(isTerminal);
        assert.equal(events.find(isTerminal)?.status, "completed");
        return events
          .filter(itemOf("system_notice"))
          .map(({ turnItem: { level, message } }) => ({ level, message }));
      });

      assert.deepEqual(yield* notices(1), [
        {
          level: "warning",
          message:
            "MCP servers skipped: docs (lume's own settings already use this name), " +
            "files (lume could not use its configuration).",
        },
      ]);
      assert.deepEqual(yield* notices(2), []);

      // Said again when lume leaves it out anew.
      host.extensionReply = { servers: [] };
      assert.deepEqual(yield* notices(3), []);
      yield* offerMcp("lume", "Bearer next", { tools: userTools(DOCS, FILES) });
      host.extensionReply = refusal;
      assert.equal((yield* notices(4)).length, 1);

      host.extensionReply = { servers: refusal.servers.slice(0, 1) };
      yield* offerMcp("lume", "Bearer one", { tools: userTools(DOCS, FILES) });
      assert.deepEqual(yield* notices(5), [
        {
          level: "warning",
          message: "MCP server skipped: docs. Lume's own settings already use this name.",
        },
      ]);

      yield* offerMcp("lume", "Bearer last", { tools: userTools(DOCS, FILES) });
      host.extensionHold = Promise.reject(new Error("docs-secret is wrong"));
      assert.deepEqual(yield* notices(6), [
        {
          level: "warning",
          message:
            "MCP servers skipped: docs, files, t3-code. " +
            "Lume did not take T3 Code's MCP servers. T3 Code offers them again with your next message.",
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("hands out a working Client after the connection ended with no Session watched", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const link = makeLumeLink(host.connector, () => "");
      yield* Effect.addFinalizer(() => Effect.promise(() => link.close()));
      const first = yield* Effect.promise(() => link.client());
      // The link notices the ended connection with no watch on it, and connects again.
      const left = new Promise<void>((done) => {
        const off = link.link.link.subscribe(() => {
          if (link.link.link.view.state === "open") return;
          off();
          done();
        });
      });
      yield* Effect.promise(() => host.dropConnection());
      yield* Effect.promise(() => left);

      const next = yield* Effect.promise(() => link.client());
      assert.notStrictEqual(next, first);
      const session = yield* Effect.promise(() =>
        next.sessions.open({ checkout: { folder: "/workspace" } }),
      );
      assert.equal(session.id, "session-1");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Live, as the link waits before its next connect on a clock of its own.
  it.live("keeps one wait on the link however often lume is asked for while away", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.away = 2;
      let waits = 0;
      const add = AbortSignal.prototype.addEventListener;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          AbortSignal.prototype.addEventListener = function (
            this: AbortSignal,
            ...args: Parameters<typeof add>
          ) {
            if (new Error("waiter").stack?.includes(".client (")) waits += 1;
            return add.apply(this, args);
          } as typeof add;
        }),
        () => Effect.sync(() => (AbortSignal.prototype.addEventListener = add)),
      );
      const link = makeLumeLink(host.connector, () => "");
      yield* Effect.addFinalizer(() => Effect.promise(() => link.close()));
      const reaches = (state: string) =>
        Effect.callback<void>((resume) => {
          const check = () => link.link.link.view.state === state && resume(Effect.void);
          const off = link.link.link.subscribe(check);
          check();
          return Effect.sync(off);
        });
      for (let retry = 0; retry < 2; retry += 1) {
        yield* reaches("connecting");
        yield* Effect.forEach([1, 2, 3], () => Effect.flip(lumeCall("client", link.client)), {
          concurrency: "unbounded",
        });
      }
      assert.equal(waits, 1);
      yield* reaches("open");
      yield* Effect.promise(() => link.client());
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
