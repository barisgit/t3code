import { assert, describe, it } from "@effect/vitest";
import { recordedAt } from "@repo/transcript/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  isTerminal,
  itemOf,
  layerTest,
  open,
  sendTurn,
  type TurnItemEvent,
} from "./adapterHarness.testkit.ts";
import { lumeCheckout } from "./connection.ts";
import { lumeInputText } from "./projection.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";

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
