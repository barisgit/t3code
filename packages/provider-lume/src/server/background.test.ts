import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  isTerminal,
  itemOf,
  layerTest,
  open,
  type Opened,
  sendTurn,
  type Event,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";

type ThreadEvent = Extract<Event, { type: "provider_thread.updated" }>;

const isThread = (event: Event): event is ThreadEvent => event.type === "provider_thread.updated";

type Task = NonNullable<ThreadEvent["providerThread"]["pendingBackgroundTasks"]>[number];

const listed = (event: ThreadEvent): ReadonlyArray<Task> =>
  event.providerThread.pendingBackgroundTasks ?? [];

/** The next thread update whose roster `holds` accepts. */
const rosterWhere = (opened: Opened, holds: (tasks: ReadonlyArray<Task>) => boolean) =>
  opened.takeEvent((event): event is ThreadEvent => isThread(event) && holds(listed(event)));

const tasksOf = (event: ThreadEvent) =>
  listed(event).map(({ taskId, kind, awaited, command }) => ({
    taskId,
    kind,
    awaited,
    command,
  }));

/** Sends a turn whose run releases a bash Call `t1` (and a service `s1` when asked), then ends. */
const releasing = Effect.fnUntraced(function* (
  host: TestLumeHost,
  opened: Opened,
  options: { readonly service?: boolean } = {},
) {
  const { key, providerTurn } = yield* sendTurn(host, opened, 1);
  const session = host.session();
  const item = session.start(key);
  session.write((log) => {
    log.tool(item, "t1", "bash", { command: "sleep 45" });
    log.release(item, "t1");
    if (options.service) {
      log.tool(item, "s1", "bash", { command: "bun run dev", service: true });
      log.release(item, "s1");
      log.detach(item, "s1");
    }
    log.end(item);
  });
  yield* opened.takeEvent(isTerminal);
  return { item, providerTurn, session };
});

describe("lume background roster", () => {
  it.effect("lists a released Call as awaited until it settles", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { item, session } = yield* releasing(host, opened);
      const listed = yield* rosterWhere(opened, (tasks) => tasks.length === 1);
      assert.deepEqual(tasksOf(listed), [
        { taskId: `tool:${item}/t1`, kind: "command", awaited: true, command: "sleep 45" },
      ]);

      session.write((log) => log.settle(item, "t1", { status: "done", value: 0, text: "slept" }));
      yield* rosterWhere(opened, (tasks) => tasks.length === 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("drops a Call lume cancelled or lost", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { item, session } = yield* releasing(host, opened, { service: true });
      yield* rosterWhere(opened, (tasks) => tasks.length === 2);

      session.write((log) => log.settle(item, "t1", { status: "cancelled" }));
      const left = yield* rosterWhere(opened, (tasks) => tasks.length === 1);
      assert.equal(listed(left)[0]?.taskId, `tool:${item}/s1`);
      session.write((log) => log.settle(item, "s1", { status: "unknown" }));
      yield* rosterWhere(opened, (tasks) => tasks.length === 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("lists a service unawaited beside an awaited Call", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { item } = yield* releasing(host, opened, { service: true });
      const listed = yield* rosterWhere(opened, (tasks) => tasks.length === 2);
      assert.deepEqual(tasksOf(listed), [
        { taskId: `tool:${item}/t1`, kind: "command", awaited: true, command: "sleep 45" },
        { taskId: `tool:${item}/s1`, kind: "command", awaited: undefined, command: "bun run dev" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps only services listed once the Session is idle, and Stop still reaches them",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { item, providerTurn, session } = yield* releasing(host, opened, { service: true });
        yield* rosterWhere(opened, (tasks) => tasks.length === 2);
        // A Stop for the reply, which ended by itself before the Stop arrived.
        yield* opened.runtime.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: providerTurn.id,
          requestRuntimeRestart: true,
          replyOnly: true,
        });
        assert.equal(session.stops.length, 0);

        session.write((log) => log.status("idle"));
        const left = yield* rosterWhere(opened, (tasks) => tasks.length === 1);
        assert.equal(listed(left)[0]?.taskId, `tool:${item}/s1`);
        yield* opened.runtime.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: providerTurn.id,
          requestRuntimeRestart: true,
        });
        assert.equal(session.stops.length, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "a Stop for everything ends the work beside a reply, also after one for the reply",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { key, providerTurn } = yield* sendTurn(host, opened);
        const session = host.session();
        const item = session.start(key);
        const stop = (scope: { readonly replyOnly?: true }) =>
          opened.runtime
            .interruptTurn({
              providerThread: opened.providerThread,
              providerTurnId: providerTurn.id,
              requestRuntimeRestart: true,
              ...scope,
            })
            .pipe(Effect.forkScoped);
        yield* stop({ replyOnly: true });
        yield* Effect.promise(() => host.until(() => session.aborted.length === 1));
        assert.equal(session.stops.length, 0);
        const everything = yield* stop({});
        yield* Effect.promise(() => host.until(() => session.stops.length === 1));
        session.write((log) =>
          log.end(item, { failure: { kind: "aborted", message: "Stopped.", retryable: false } }),
        );
        yield* Fiber.join(everything);
        assert.equal(session.aborted.length, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a Stop for everything reaches earlier work while the message is not yet taken", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      yield* releasing(host, opened);
      const { providerTurn } = yield* sendTurn(host, opened, 2);
      yield* opened.runtime.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.equal(host.session().stops.length, 1);
      assert.deepEqual(host.session().aborted, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rebuilds the roster from the host's view when T3 opens the Session again", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const first = yield* open(host);
      const { item } = yield* releasing(host, first, { service: true });
      yield* rosterWhere(first, (tasks) => tasks.length === 2);

      const again = yield* open(host, first.providerThread);
      const rebuilt = yield* rosterWhere(again, (tasks) => tasks.length === 2);
      assert.deepEqual(
        tasksOf(rebuilt).map(({ taskId, awaited }) => ({ taskId, awaited })),
        [
          { taskId: `tool:${item}/t1`, awaited: true },
          { taskId: `tool:${item}/s1`, awaited: undefined },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("drops work from the list when it ended before the Session opened again", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const first = yield* open(host);
      const { item, session } = yield* releasing(host, first);
      const { providerThread } = yield* rosterWhere(first, (tasks) => tasks.length === 1);
      session.write((log) => log.settle(item, "t1", { status: "done", value: 0, text: "slept" }));

      const again = yield* open(host, providerThread);
      yield* rosterWhere(again, (tasks) => tasks.length === 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops a Session opened again when T3 stops the thread's background work", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const first = yield* open(host);
      const { providerTurn, session } = yield* releasing(host, first, { service: true });
      yield* rosterWhere(first, (tasks) => tasks.length === 2);

      const again = yield* open(host, first.providerThread);
      yield* rosterWhere(again, (tasks) => tasks.length === 2);
      yield* again.runtime.interruptTurn({
        providerThread: again.providerThread,
        providerTurnId: providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.equal(session.stops.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels one released Call and leaves the others and the Session running", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { item, session } = yield* releasing(host, opened, { service: true });
      yield* rosterWhere(opened, (tasks) => tasks.length === 2);

      yield* opened.runtime.stopTask!({
        providerThread: opened.providerThread,
        taskId: `tool:${item}/s1`,
      });
      const left = yield* rosterWhere(opened, (tasks) => tasks.length === 1);
      assert.equal(listed(left)[0]?.taskId, `tool:${item}/t1`);
      assert.deepEqual([session.stops, session.aborted], [[], []]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels a foreground Call and lets its run go on", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.tool(item, "t1", "bash", { command: "sleep 45" }));
      const running = yield* opened.takeEvent(itemOf("command_execution", "running"));
      const stop = opened.runtime.stopTask!({
        providerThread: opened.providerThread,
        taskId: running.turnItem.nativeItemRef!.nativeId!,
      });
      yield* stop;
      const cancelled = yield* opened.takeEvent(itemOf("command_execution"));
      assert.deepEqual(
        [cancelled.turnItem.id, cancelled.turnItem.status],
        [running.turnItem.id, "interrupted"],
      );
      // The Call ended meanwhile, which is what the Stop asked for.
      yield* stop;

      session.write((log) => {
        log.step(item, "c1", ["Went on."]);
        log.end(item);
      });
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "completed");
      assert.deepEqual([session.stops, session.aborted], [[], []]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a Stop that races the command's end succeeds, and the row says how it ended", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      const stop = (call: string) =>
        opened.runtime.stopTask!({
          providerThread: opened.providerThread,
          taskId: `tool:${item}/${call}`,
        });
      session.write((log) => log.tool(item, "t1", "bash", { command: "make" }));
      yield* opened.takeEvent(itemOf("command_execution", "running"));
      // T3 has not read the end when it asks.
      session.write((log) => log.settle(item, "t1", { status: "done", value: 0, text: "made" }));
      yield* stop("t1");
      yield* opened.takeEvent(itemOf("command_execution", "completed"));

      session.write((log) => log.tool(item, "t2", "bash", { command: "sleep 45" }));
      yield* opened.takeEvent(itemOf("command_execution", "running"));
      yield* Effect.all([stop("t2"), stop("t2")], { concurrency: "unbounded" });
      yield* opened.takeEvent(itemOf("command_execution", "interrupted"));
      session.write((log) => log.end(item));
      const events = yield* opened.takeUntil(isTerminal);
      assert.deepEqual(events.filter(itemOf("command_execution")), []);
      assert.deepEqual([session.stops, session.aborted], [[], []]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels a command that waits for an approval", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.tool(item, "t1", "bash", { command: "rm -r build" });
        log.misrecord(item, "t1", "waiting");
      });
      const { turnItem } = yield* opened.takeEvent(itemOf("command_execution", "running"));
      yield* opened.runtime.stopTask!({
        providerThread: opened.providerThread,
        taskId: turnItem.nativeItemRef!.nativeId!,
      });
      const cancelled = yield* opened.takeEvent(itemOf("command_execution", "interrupted"));
      assert.equal(cancelled.turnItem.id, turnItem.id);
      assert.deepEqual([session.stops, session.aborted], [[], []]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses to cancel a Call lume does not have", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { session } = yield* releasing(host, opened);
      const refused = yield* opened.runtime.stopTask!({
        providerThread: opened.providerThread,
        taskId: "tool:gone/t1",
      }).pipe(Effect.flip);
      assert.include(refused.message, "no longer has this command");
      assert.deepEqual([session.stops, session.aborted], [[], []]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
