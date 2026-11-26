import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  INSTANCE_ID,
  isTerminal,
  itemOf,
  layerTest,
  open,
  type Opened,
  sendTurn,
  THREAD_ID,
} from "./adapterHarness.testkit.ts";
import { lumeCheckout, makeLumeLink } from "./connection.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";

/** Drops the connection and waits until the Session's transcript reaches T3 on the next one. */
const reconnect = Effect.fnUntraced(function* (host: TestLumeHost, opened: Opened, item: string) {
  yield* Effect.promise(() => host.dropConnection());
  host.session().write((log) => log.step(item, "c-after", ["After the gap"]));
  yield* opened.takeEvent(itemOf("assistant_message"));
});

const offerMcp = Effect.fnUntraced(function* () {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  yield* sessions.set({
    environmentId: EnvironmentId.make("environment-test"),
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("lume"),
    endpoint: "http://127.0.0.1:1/mcp",
    authorizationHeader: "Bearer test",
    browserToolsAvailable: false,
  });
});

describe("lume writes after a reconnect", () => {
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

  it.effect("aborts on the next Client when the connection ends before the abort is answered", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.abortDrops = () => host.dropConnection();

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

  it.effect("applies a changed selection on the Client the link reconnected on", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const item = host.session().start(key);
      yield* reconnect(host, opened, item);
      host.session().write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);

      yield* sendTurn(host, opened, 2, { model: { instanceId: INSTANCE_ID, model: "acme/other" } });
      assert.deepEqual(host.selects.at(-1), { session: "session-1", model: "acme/other" });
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

  it.effect("warns when lume leaves T3's MCP server out", () => {
    const warnings: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
    });
    return Effect.gen(function* () {
      yield* offerMcp();
      const host = new TestLumeHost();
      host.extensionReply = { servers: [{ id: "t3-code", reason: "Not reachable." }] };
      yield* open(host);
      assert.isTrue(
        warnings.some((warning) => /t3-code: Not reachable\./.test(warning)),
        warnings.join("\n"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(layerTest, Logger.layer([logger], { mergeWithExisting: false }))),
    );
  });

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
        next.sessions.open({ checkout: lumeCheckout("/workspace") }),
      );
      assert.equal(session.id, "session-1");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
