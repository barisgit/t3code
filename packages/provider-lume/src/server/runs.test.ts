import { assert, describe, it } from "@effect/vitest";
import type { MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import {
  isTerminal,
  itemOf,
  layerTest,
  open,
  sendTurn,
  type Event,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";

const isThread = (event: Event): event is Extract<Event, { type: "provider_thread.updated" }> =>
  event.type === "provider_thread.updated";

describe("lume runs", () => {
  it.effect("ends a turn whose run lume holds, and cancels the held run before the next send", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.status = "held";
      session.write((log) => log.mark("run.held", item));
      const held = yield* opened.takeEvent(isTerminal);
      assert.equal(held.status, "failed");
      assert.match(held.failure?.message ?? "", /holds this run/);

      yield* sendTurn(host, opened, 2);
      assert.deepEqual(session.recovers, ["cancel"]);
      assert.equal(session.sends.length, 2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a released Call running after its turn ends, until it settles", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.tool(item, "t1", "build");
        log.release(item, "t1");
        log.step(item, "c1", ["Building in the background."]);
        log.end(item);
      });
      const ended = yield* opened.takeUntil(isTerminal);
      const tool = ended.findLast(itemOf("dynamic_tool"));
      assert.equal(tool?.turnItem.status, "running");
      const thread = ended.findLast(isThread);
      assert.equal(thread?.pendingBackgroundWork, true);

      session.write((log) => log.settle(item, "t1", { status: "done", value: 0, text: "built" }));
      const settled = yield* opened.takeEvent(itemOf("dynamic_tool", "completed"));
      assert.equal(settled.turnItem.id, tool?.turnItem.id);
      assert.equal((yield* opened.takeEvent(isThread)).pendingBackgroundWork, false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels the released Calls in lume when T3 stops the thread's background work", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.tool(item, "t1", "build");
        log.release(item, "t1");
        log.end(item);
      });
      yield* opened.takeUntil(isTerminal);

      // T3's background Stop interrupts the settled turn and asks the runtime to restart.
      yield* opened.runtime.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.deepEqual(
        session.cancels.map((cancel) => cancel.call),
        [`${item}/t1`],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers a late result's run as a continuation, which shows it", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.tool(item, "t1", "build");
        log.release(item, "t1");
        log.end(item);
      });
      yield* opened.takeEvent(isTerminal);
      let result = "";
      session.write((log) => {
        log.settle(item, "t1", { status: "done", value: 0, text: "built" });
        result = log.result(`${item}/t1`);
        log.startLinked(result, item, "t1");
        log.step(result, "c9", ["The build finished."]);
      });
      const offer = yield* Queue.take(opened.continuations);
      assert.equal(offer.providerThreadId, opened.providerThread.id);

      yield* sendTurn(host, opened, 2, { wake: offer.messageId as MessageId });
      const events = yield* opened.takeUntil((event) => event.type === "turn_item.updated");
      const reply = events.find(itemOf("assistant_message"));
      assert.equal(reply?.turnItem.text, "The build finished.");
      assert.equal(session.sends.length, 1, "a continuation sends nothing");

      session.write((log) => log.end(result));
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a compaction a turn records", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.compaction(item, "summary");
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);
      const compaction = events.find(itemOf("compaction"));
      assert.equal(compaction?.turnItem.status, "completed");
      assert.equal(compaction?.turnItem.title, "summary");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "shows an agent a tool starts as a subagent with its own thread, prompt and result",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { key } = yield* sendTurn(host, opened, 1);
        const session = host.session();
        const item = session.start(key);
        const child = host.add("child-1");
        session.write((log) => log.tool(item, "t1", "agent", { prompt: "Count the files" }));
        session.bear(item, "t1", "child-1");
        const created = yield* opened.takeEvent(
          (event): event is Extract<Event, { type: "app_thread.created" }> =>
            event.type === "app_thread.created",
        );
        const started = yield* opened.takeEvent(itemOf("subagent", "running"));
        assert.equal(started.turnItem.childThreadId, created.appThread.id);
        assert.equal(started.turnItem.prompt, "Count the files");

        session.write((log) => {
          log.settle(item, "t1", { status: "done", value: 1, text: "started" });
          log.end(item);
        });
        yield* opened.takeEvent(isTerminal);
        child.write((log) => {
          const task = log.send("Count the files");
          log.start(task);
          log.step(task, "c1", ["42 files"]);
          log.end(task);
        });
        const done = yield* opened.takeEvent(itemOf("subagent", "completed"));
        assert.equal(done.turnItem.id, started.turnItem.id);
        assert.equal(done.turnItem.result, "42 files");
        // A settled child is no longer followed.
        yield* Effect.promise(() => child.unread());
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "shows a running subagent's text and tool calls in its child thread as they happen",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { key } = yield* sendTurn(host, opened, 1);
        const session = host.session();
        const item = session.start(key);
        const child = host.add("child-1");
        session.write((log) => log.tool(item, "t1", "agent", { prompt: "Count the files" }));
        session.bear(item, "t1", "child-1");
        const created = yield* opened.takeEvent(
          (event): event is Extract<Event, { type: "app_thread.created" }> =>
            event.type === "app_thread.created",
        );
        const childThread = created.appThread.id;

        let task = "";
        child.write((log) => {
          task = log.send("Count the files");
          log.start(task);
          log.step(task, "model/0/0", ["Listing the folder."]);
          log.tool(task, "c1", "bash", { command: "ls" });
        });
        const text = yield* opened.takeEvent(
          (event): event is Extract<Event, { type: "turn_item.updated" }> =>
            itemOf("assistant_message")(event) && event.turnItem.threadId === childThread,
        );
        assert.equal(
          text.turnItem.type === "assistant_message" && text.turnItem.text,
          "Listing the folder.",
        );
        assert.equal(text.turnItem.runId, null);
        const tool = yield* opened.takeEvent(
          (event): event is Extract<Event, { type: "turn_item.updated" }> =>
            itemOf("command_execution", "running")(event) &&
            event.turnItem.threadId === childThread,
        );

        child.write((log) => {
          log.settle(task, "c1", { status: "done", value: 0, text: "a b" });
          log.step(task, "model/1/0", ["2 files"]);
          log.end(task);
        });
        const settled = yield* opened.takeEvent(
          (event): event is Extract<Event, { type: "turn_item.updated" }> =>
            itemOf("command_execution", "completed")(event) &&
            event.turnItem.threadId === childThread,
        );
        assert.equal(settled.turnItem.id, tool.turnItem.id);
        yield* opened.takeEvent(itemOf("subagent", "completed"));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("names each child of a tool that starts several after its own entry of the input", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      host.add("child-1");
      host.add("child-2");
      session.write((log) =>
        log.tool(item, "t1", "agent", {
          run: [
            { role: "explorer", label: "surveyor", task: "Count the files" },
            { role: "reviewer", task: "Review the notes" },
          ],
        }),
      );
      session.bear(item, "t1", "child-1");
      session.bear(item, "t1", "child-2");
      const isCreated = (event: Event): event is Extract<Event, { type: "app_thread.created" }> =>
        event.type === "app_thread.created";
      const first = yield* opened.takeEvent(isCreated);
      const second = yield* opened.takeEvent(isCreated);
      assert.deepEqual(
        [first.appThread.title, second.appThread.title],
        ["surveyor", "Review the notes"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ends a subagent whose transcript lume refuses to show, and stops following it", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.tool(item, "t1", "agent", { prompt: "Count the files" }));
      // The host holds no Session for this child, so its watch is refused.
      session.bear(item, "t1", "child-missing");
      const failed = yield* opened.takeEvent(itemOf("subagent", "failed"));
      assert.equal(failed.turnItem.prompt, "Count the files");
      const thread = yield* opened.takeEvent(isThread);
      assert.equal(thread.pendingBackgroundWork, false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
