import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  type Event,
  itemOf,
  layerTest,
  open,
  type Opened,
  sendTurn,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost, type TestLumeSession } from "./lumeHost.testkit.ts";

type OutputEvent = Extract<Event, { type: "command_output.delta" }>;

const isOutput = (event: Event): event is OutputEvent => event.type === "command_output.delta";
const isRow = itemOf("command_execution");
const shown = ({ chunk, replace }: OutputEvent) => (replace === true ? { replace: chunk } : chunk);

/** A turn whose run has the bash Call `t1` running, which wrote `before` until T3 shows it. */
const running = Effect.fnUntraced(function* (before = "") {
  const host = new TestLumeHost();
  const opened = yield* open(host);
  const { key } = yield* sendTurn(host, opened);
  const session = host.session();
  const item = session.start(key);
  if (before !== "") session.print(item, "t1", before, false);
  session.write((log) => log.tool(item, "t1", "bash", { command: "make" }));
  const { turnItem: row } = yield* opened.takeEvent(itemOf("command_execution", "running"));
  yield* Effect.promise(() => host.until(() => session.callReads.length === 1));
  return { host, opened, session, item, row };
});

const lines = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => `line ${from + index}\n`).join("");

/** Resolves once T3 projected everything the Session logged before. */
const marker = Effect.fnUntraced(function* (
  opened: Opened,
  session: TestLumeSession,
  item: string,
) {
  session.write((log) => log.step(item, "marker", ["Marker."]));
  yield* opened.takeEvent(itemOf("assistant_message"));
});

describe("lume live command output", () => {
  it.effect("appends what a running command writes, without publishing its row again", () =>
    Effect.gen(function* () {
      const { opened, session, item, row } = yield* running("start\n");
      const first = yield* opened.takeEvent(isOutput);
      assert.deepEqual([first.threadId, first.itemId], [row.threadId, row.id]);
      assert.deepEqual(shown(first), { replace: "start\n" });

      session.print(item, "t1", "één\n");
      const events = yield* opened.takeUntil(isOutput);
      assert.deepEqual(events.filter(isOutput).map(shown), ["één\n"]);
      assert.deepEqual(events.filter(isRow), []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows masked output as lume gives it, whatever the secrets' lengths", () =>
    Effect.gen(function* () {
      const { opened, session, item } = yield* running();
      const next = opened.takeEvent(isOutput).pipe(Effect.map(shown));
      for (const mask of ["*", "[a mask longer than the secret]"]) {
        session.secret = { text: "SECRET", mask };
        session.print(item, "t1", "key SEC");
        yield* next;
        // The secret was shown in part before the host could tell it was one.
        session.print(item, "t1", "RET\n");
        const replaced = yield* next;
        assert.isTrue(typeof replaced === "object" && replaced.replace.endsWith(`key ${mask}\n`));
        session.print(item, "t1", "SECRET\n");
        assert.equal(yield* next, `${mask}\n`);
        session.print(item, "t1", "end\n");
        assert.equal(yield* next, "end\n");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("replaces a secret of several lines that was shown in part", () =>
    Effect.gen(function* () {
      const { opened, session, item } = yield* running();
      session.secret = { text: "SEC\n=\nRET", mask: "*" };
      session.print(item, "t1", "=\nkey SEC\n=\n");
      yield* opened.takeEvent(isOutput);
      session.print(item, "t1", "RET\n");
      assert.deepEqual(shown(yield* opened.takeEvent(isOutput)), { replace: "=\nkey *\n" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Past its limit lume gives only the output's end, and where that continues what T3 has is unknown.
  it.effect.each([
    {
      name: "a line after a long log",
      before: lines(0, 10_000),
      after: "last\n",
      ends: "line 9999\nlast\n",
    },
    {
      name: "a secret of several lines shown in part",
      before: `${"x".repeat(64 * 1024)}\n=\nkey SEC\n=\n`,
      after: "RET\n",
      ends: "=\nkey *\n",
    },
    {
      name: "more of the same lines",
      before: "a\n".repeat(40_000),
      after: "a\n".repeat(10),
      ends: "a\n",
    },
    {
      name: "many equal lines with another ending",
      before: `${"a\n".repeat(40_000)}SEC\n=\n`,
      after: "RET\n",
      ends: "a\n*\n",
    },
  ])("replaces the end of a long output: $name", ({ before, after, ends }) =>
    Effect.gen(function* () {
      const { opened, session, item } = yield* running(before);
      session.secret = { text: "SEC\n=\nRET", mask: "*" };
      yield* opened.takeEvent(isOutput);
      session.print(item, "t1", after);
      yield* marker(opened, session, item);
      yield* TestClock.adjust("500 millis");
      const next = yield* opened.takeEvent(isOutput);
      assert.isTrue(next.replace);
      assert.isTrue(next.chunk.endsWith(ends));
      assert.notInclude(next.chunk, "SEC");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows the end of a command without waiting for its next read", () =>
    Effect.gen(function* () {
      const { opened, session, item } = yield* running(lines(0, 10_000));
      yield* opened.takeEvent(isOutput);
      session.print(item, "t1", "last\n");
      session.write((log) => log.settle(item, "t1", { status: "done", value: 0, text: "all" }));
      const settled = yield* opened.takeEvent(itemOf("command_execution", "completed"));
      assert.equal(settled.turnItem.output, "all");
      yield* TestClock.adjust("1 second");
      assert.equal(session.callReads.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("replaces a large output at most twice a second", () =>
    Effect.gen(function* () {
      const { opened, session, item } = yield* running(lines(0, 10_000));
      yield* opened.takeEvent(isOutput);
      for (const from of [10_000, 20_000, 30_000])
        session.print(item, "t1", lines(from, from + 10_000));
      yield* marker(opened, session, item);
      yield* TestClock.adjust("499 millis");
      assert.equal(session.callReads.length, 1);
      yield* TestClock.adjust("1 millis");
      const next = yield* opened.takeEvent(isOutput);
      assert.isTrue(next.replace);
      assert.isTrue(next.chunk.endsWith("line 39999\n"));
      assert.equal(session.callReads.length, 2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives T3 the whole output to recover with when it dropped the start", () =>
    Effect.gen(function* () {
      const { opened, session, item } = yield* running("start\n");
      yield* opened.takeEvent(isOutput);
      session.print(item, "t1", "more\n");
      const more = yield* opened.takeEvent(isOutput);
      assert.deepEqual([more.chunk, more.snapshot?.()], ["more\n", "start\nmore\n"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads once more for all that was written during a read", () =>
    Effect.gen(function* () {
      const { host, opened, session, item } = yield* running("0");
      yield* opened.takeEvent(isOutput);
      const hold = Promise.withResolvers<void>();
      session.callHold = hold.promise;
      session.print(item, "t1", "1");
      yield* Effect.promise(() => host.until(() => session.callReads.length === 2));
      for (const text of ["2", "3", "4"]) session.print(item, "t1", text);
      // The text shows that T3 projected every write before it.
      session.write((log) => log.step(item, "c1", ["Marker."]));
      yield* opened.takeEvent(itemOf("assistant_message"));
      assert.equal(session.callReads.length, 2);
      hold.resolve();
      assert.equal(shown(yield* opened.takeEvent(isOutput)), "1234");
      session.print(item, "t1", "5");
      assert.equal(shown(yield* opened.takeEvent(isOutput)), "5");
      assert.isAtMost(session.callReads.length, 4);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads what was written while the connection was down", () =>
    Effect.gen(function* () {
      const { host, opened, session, item } = yield* running("before\n");
      yield* opened.takeEvent(isOutput);
      yield* Effect.promise(() => host.dropConnection());
      session.print(item, "t1", "during\n", false);
      assert.equal(shown(yield* opened.takeEvent(isOutput)), "during\n");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows nothing live after the command ended, whose row has the final output", () =>
    Effect.gen(function* () {
      const { host, opened, session, item } = yield* running("0");
      yield* opened.takeEvent(isOutput);
      const hold = Promise.withResolvers<void>();
      session.callHold = hold.promise;
      session.print(item, "t1", "1");
      yield* Effect.promise(() => host.until(() => session.callReads.length === 2));
      session.write((log) => log.settle(item, "t1", { status: "done", value: 0, text: "all" }));
      const settled = yield* opened.takeEvent(itemOf("command_execution", "completed"));
      assert.equal(settled.turnItem.output, "all");

      hold.resolve();
      session.write((log) => log.tool(item, "t2", "bash", { command: "next" }));
      session.print(item, "t2", "second");
      const next = yield* opened.takeEvent(isOutput);
      assert.notEqual(next.itemId, settled.turnItem.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a released command's output after its turn ended", () =>
    Effect.gen(function* () {
      const { opened, session, item, row } = yield* running("0");
      yield* opened.takeEvent(isOutput);
      session.write((log) => {
        log.release(item, "t1");
        log.end(item);
      });
      yield* opened.takeUntil((event) => event.type === "turn.terminal");
      session.print(item, "t1", "1");
      const later = yield* opened.takeEvent(isOutput);
      assert.deepEqual([later.itemId, shown(later)], [row.id, "1"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a subagent's command in the subagent's thread", () =>
    Effect.gen(function* () {
      const { host, opened, session, item } = yield* running();
      const child = host.add("child-1");
      session.write((log) => log.tool(item, "a1", "agent", { prompt: "Build" }));
      session.bear(item, "a1", child.id);
      let task = "";
      child.write((log) => {
        task = log.send("Build", { key: "kernel/own/1", from: "parent" });
        log.start(task);
        log.tool(task, "t1", "bash", { command: "make" });
      });
      const row = yield* opened.takeEvent(
        (event): event is Extract<Event, { type: "turn_item.updated" }> =>
          isRow(event) && event.turnItem.runId === null,
      );
      child.print(task, "t1", "built\n");
      const output = yield* opened.takeEvent(isOutput);
      assert.deepEqual(
        [output.threadId, output.itemId, output.chunk],
        [row.turnItem.threadId, row.turnItem.id, "built\n"],
      );
      assert.equal(child.handles, 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
