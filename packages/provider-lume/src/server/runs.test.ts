import { assert, describe, it } from "@effect/vitest";
import { recordedAt } from "@repo/transcript/testing";
import * as DateTime from "effect/DateTime";
import { MessageId, ProviderSessionId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";

import {
  appThread,
  INSTANCE_ID,
  isTerminal,
  itemOf,
  layerTest,
  open,
  runClock,
  type Opened,
  runtimePolicy,
  sendTurn,
  THREAD_ID,
  type Event,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost, type TestLumeSession } from "./lumeHost.testkit.ts";

const isThread = (event: Event): event is Extract<Event, { type: "provider_thread.updated" }> =>
  event.type === "provider_thread.updated";
const isSubagent = (event: Event): event is Extract<Event, { type: "subagent.updated" }> =>
  event.type === "subagent.updated";
/** Whether `event` settles the root of child thread `threadId` as `status`. */
const settlesRoot = (threadId: string, status: string) => (event: Event) =>
  event.type === "node.updated" &&
  event.node.threadId === threadId &&
  event.node.kind === "root_turn" &&
  event.node.status === status;

const isSession = (event: Event): event is Extract<Event, { type: "provider_session.updated" }> =>
  event.type === "provider_session.updated";
const aborted = { failure: { kind: "aborted", message: "Stopped.", retryable: false } } as const;

/** A turn whose run wrote "First half." before lume held it. */
const heldTurn = Effect.fnUntraced(function* (host: TestLumeHost, opened: Opened) {
  const { key, providerTurn } = yield* sendTurn(host, opened, 1);
  const session = host.session();
  const item = session.start(key);
  session.status = "held";
  session.write((log) => {
    log.step(item, "c1", ["First half."]);
    log.mark("run.held", item);
  });
  return { item, providerTurn, session };
});

/** The rest of a run lume held, resumed by lume itself or by another client. */
const resume = (session: TestLumeSession, item: string) => {
  session.status = "running";
  session.write((log) => {
    log.mark("run.resume", item);
    log.step(item, "c2", ["Second half."]);
    log.end(item);
  });
};
const replies = (events: ReadonlyArray<Event>) =>
  events.filter(itemOf("assistant_message")).map((event) => event.turnItem.text);

/** Starts child `child-1` from a turn that then ends, and closes T3's session while it runs. */
const detachFromRunningChild = (host: TestLumeHost) =>
  Effect.gen(function* () {
    const opened = yield* open(host);
    const { key } = yield* sendTurn(host, opened);
    const parent = host.session();
    const item = parent.start(key);
    const child = host.add("child-1");
    parent.write((log) => log.tool(item, "agent", "agent", { prompt: "Survey the files" }));
    parent.bear(item, "agent", child.id);
    const subagent = yield* opened.takeEvent(isSubagent);
    const card = yield* opened.takeEvent(itemOf("subagent", "running"));
    const ended = yield* opened.takeUntil(isTerminal).pipe(Effect.forkScoped);
    parent.write((log) => {
      log.settle(item, "agent", { status: "done", value: "started" });
      log.end(item);
    });
    yield* Fiber.join(ended);
    return {
      child,
      providerThread: opened.providerThread,
      known: { subagent: subagent.subagent, card: card.turnItem },
    };
  }).pipe(Effect.scoped);

describe("lume runs", () => {
  it.effect(
    "keeps a turn waiting while lume holds its run, takes a steer, and shows the rest",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { item, providerTurn, session } = yield* heldTurn(host, opened);
        yield* opened.takeEvent(
          (event): event is Extract<Event, { type: "provider_session.updated" }> =>
            isSession(event) && event.providerSession.status === "waiting",
        );
        yield* opened.runtime.steerTurn({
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
        });
        assert.equal(session.sends.at(-1)?.delivery, "steer");

        // A restarted host holds the run it interrupted, then resumes it by itself.
        yield* Effect.promise(() => host.dropConnection());
        resume(session, item);
        const events = yield* opened.takeUntil(isTerminal);
        assert.deepEqual(replies(events), ["Second half."]);
        assert.equal(events.find(isTerminal)?.status, "completed");
        assert.equal(yield* Queue.size(opened.continuations), 0);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ends a turn whose held run needs a person, and cancels it before the next send", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      host.session().heldReason = "state-unavailable";
      const { item, session } = yield* heldTurn(host, opened);
      const held = yield* opened.takeEvent(isTerminal);
      assert.equal(held.status, "failed");
      assert.match(held.failure?.message ?? "", /holds this run/);

      const { key } = yield* sendTurn(host, opened, 2);
      assert.deepEqual(session.recovers, ["cancel"]);
      assert.equal(session.sends.length, 2);
      session.write((log) => log.end(item, aborted));
      const next = session.start(key);
      session.write((log) => log.end(next));
      yield* opened.takeEvent(isTerminal);
      assert.equal(yield* Queue.size(opened.continuations), 0, "a cancelled run is no wake");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ends a turn whose run stays held, and offers each later resume with the rest", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { item, session } = yield* heldTurn(host, opened);
      yield* runClock;
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "failed");

      // Resumed, and held again before T3 saw it end.
      session.write((log) => {
        log.mark("run.resume", item);
        log.step(item, "again", ["A bit more."]);
      });
      const first = yield* Queue.take(opened.continuations);
      yield* sendTurn(host, opened, 2, { wake: first.messageId as MessageId });
      session.write((log) => log.mark("run.held", item));
      const again = yield* opened.takeUntil(isTerminal);
      assert.deepEqual(replies(again), ["A bit more."]);
      assert.equal(again.find(isTerminal)?.status, "failed");

      resume(session, item);
      const second = yield* Queue.take(opened.continuations);
      assert.notEqual(second.messageId, first.messageId);
      yield* sendTurn(host, opened, 3, { wake: second.messageId as MessageId });
      const events = yield* opened.takeUntil(isTerminal);
      assert.deepEqual(replies(events), ["Second half."]);
      assert.deepEqual(events.filter(itemOf("user_message")), []);
      assert.equal(events.find(isTerminal)?.status, "completed");
      assert.equal(yield* Queue.size(opened.continuations), 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels a held run on Stop, asking again after lume refused", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { item, providerTurn, session } = yield* heldTurn(host, opened);
      yield* opened.takeEvent(itemOf("assistant_message"));
      session.recoverRefusals = 1;
      yield* runClock;
      const stopping = yield* opened.runtime
        .interruptTurn({ providerThread: opened.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => session.firstRecover);
      session.write((log) => log.end(item, aborted));
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "interrupted");
      yield* Fiber.join(stopping);
      assert.deepEqual(session.recovers, ["cancel"]);
      assert.deepEqual(session.aborted, []);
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

  it.effect("stops the Session and its agents when T3 stops a settled turn's child", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      const child = host.add("child-1");
      session.write((log) => log.tool(item, "t1", "agent", { prompt: "Run the tests" }));
      session.bear(item, "t1", child.id);
      session.write((log) => {
        log.settle(item, "t1", { status: "done", value: "started" });
        log.end(item);
      });
      yield* opened.takeUntil(isTerminal);
      assert.isTrue(yield* opened.runtime.hasPendingBackgroundWork!);

      // T3's background Stop interrupts the settled turn and asks the runtime to restart.
      yield* opened.runtime.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.deepEqual(session.stops, ["Stopped from T3 Code."]);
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
          log.inputPresentation({
            v: 1,
            item: task,
            key: `k${task}`,
            parts: [{ source: "parent", task: true }],
          });
          log.start(task);
          log.step(task, "c1", ["42 files"]);
          log.end(task);
        });
        const events = yield* opened.takeUntil(itemOf("subagent", "completed"));
        const done = events.find(itemOf("subagent", "completed"))!;
        // The child's thread settles before its card, so a card never ends over a running thread.
        assert.isTrue(events.some(settlesRoot(created.appThread.id, "completed")));
        assert.deepEqual(
          events
            .filter(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.threadId === created.appThread.id,
            )
            .map((event) => event.type === "turn_item.updated" && event.turnItem.type),
          ["user_message", "assistant_message"],
        );
        const prompt = events.find(itemOf("user_message"))!.turnItem;
        assert.equal(prompt.text, "Count the files");
        assert.equal(prompt.createdBy, "agent");
        assert.equal(prompt.senderThreadId, started.turnItem.threadId);
        const message = events.find(
          (e) => e.type === "message.updated" && e.message.id === prompt.messageId,
        );
        assert.isTrue(
          message?.type === "message.updated" &&
            message.message.role === "user" &&
            message.message.createdBy === "agent" &&
            message.message.senderThreadId === started.turnItem.threadId,
        );
        assert.equal(done.turnItem.id, started.turnItem.id);
        assert.equal(done.turnItem.result, "42 files");
        // A settled child is no longer followed.
        yield* Effect.promise(() => child.unread());
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows the model and level the host resolved for a child, not its parent's", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      const child = host.add("child-1");
      child.running = { role: "reviewer", model: "openai/sol", thinking: "high" };
      session.write((log) => log.tool(item, "t1", "agent", { role: "reviewer", task: "Review" }));
      session.bear(item, "t1", "child-1");
      const created = yield* opened.takeEvent(
        (event): event is Extract<Event, { type: "app_thread.created" }> =>
          event.type === "app_thread.created",
      );
      const card = yield* opened.takeEvent(isSubagent);
      assert.deepEqual(created.appThread.modelSelection.model, "openai/sol");
      assert.deepEqual(created.appThread.modelSelection.options, [
        { id: "role", value: "reviewer" },
        { id: "thinking", value: "high" },
      ]);
      assert.equal(card.subagent.model, "openai/sol");
      assert.deepEqual(card.subagent.modelSelection, created.appThread.modelSelection);

      // The child switches on the host: its card follows what its transcript says it runs.
      child.write((log) =>
        log.noteSwitch({
          model: "openai/plain",
          resolved: { v: 1, role: "reviewer", model: "openai/plain", thinking: "low" },
        }),
      );
      const switched = yield* opened.takeEvent(
        (event): event is Extract<Event, { type: "subagent.updated" }> =>
          isSubagent(event) && event.subagent.model === "openai/plain",
      );
      assert.deepEqual(switched.subagent.modelSelection?.options, [
        { id: "role", value: "reviewer" },
        { id: "thinking", value: "low" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "replays a child's task before its yielded tool, with one result at the historical end",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { key } = yield* sendTurn(host, opened);
        const session = host.session();
        const item = session.start(key);
        host.add("child-1").write((log) => {
          const task = log.send("List files");
          log.start(task);
          log.tool(task, "job", "bash", { command: "ls" });
          log.settle(task, "job", { status: "done", value: 0, text: "file.txt" });
          log.end(task);
          const wake = log.send("file.txt");
          log.start(wake);
          log.step(wake, "c1", ["One file"]);
          log.end(wake);
          const record = `${task}/job`;
          log.toolOutcome({
            v: 1,
            run: task,
            record,
            status: "done",
            endedAt: recordedAt(80),
            durationMs: 2000,
          });
          log.inputPresentation({
            v: 1,
            item: task,
            key: `k${task}`,
            parts: [{ source: "parent", task: true }],
          });
          log.inputPresentation({
            v: 1,
            item: wake,
            key: `k${wake}`,
            parts: [{ source: "bash", report: { record } }],
          });
        });
        session.write((log) => log.tool(item, "t1", "agent"));
        session.bear(item, "t1", "child-1");
        const events = yield* opened.takeUntil(itemOf("subagent", "completed"));
        const rows = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.runId === null
            ? [event.turnItem.type]
            : [],
        );
        assert.deepEqual(rows, ["user_message", "command_execution", "assistant_message"]);
        assert.equal(events.findLast(itemOf("subagent"))?.turnItem.prompt, "List files");
        const tool = events.find(itemOf("command_execution"))!.turnItem;
        assert.equal(tool.output, "file.txt");
        assert.equal(tool.status, "completed");
        assert.equal(DateTime.formatIso(tool.completedAt!), recordedAt(80));
        assert.equal(DateTime.formatIso(tool.startedAt!), recordedAt(78));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("projects a child’s linked run with one task and a distinct extension steer", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      host.add("child-1").write((log) => {
        const task = log.send("Build", { key: "kernel/start", from: session.id });
        log.start(task);
        log.tool(task, "job", "build");
        log.release(task, "job");
        log.end(task);
        log.settle(task, "job", { status: "done", value: 0, text: "built" });
        const result = log.result(`${task}/job`);
        log.startLinked(result, task, "job");
        const steer = log.send("Review", { delivery: "steer" });
        log.steer(result, steer, "boundary/0/joined/0");
        log.consume(steer);
        log.step(result, "c1", ["Reviewed"]);
        log.end(result);
        log.inputPresentation({
          v: 1,
          item: steer,
          key: `k${steer}`,
          parts: [{ source: "checks" }],
        });
      });
      session.write((log) => log.tool(item, "t1", "agent"));
      session.bear(item, "t1", "child-1");
      const events = yield* opened.takeUntil(itemOf("subagent", "completed"));
      assert.deepEqual(
        events.filter(itemOf("system_notice")).map(({ turnItem }) => turnItem.message),
        ["From checks\nReview"],
      );
      assert.deepEqual(
        events.filter(itemOf("user_message")).map((e) => e.turnItem.text),
        ["Build"],
      );
      assert.equal(events.find(itemOf("assistant_message"))?.turnItem.text, "Reviewed");
      assert.equal(events.findLast(itemOf("subagent"))?.turnItem.result, "Reviewed");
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

  it.effect("a refused reconnect does not cancel a durable child", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const parent = host.session();
      const item = parent.start(key);
      const child = host.add("child-1");
      parent.write((log) => log.tool(item, "agent", "agent", { prompt: "Survey" }));
      parent.bear(item, "agent", child.id);
      const { subagent } = yield* opened.takeEvent(isSubagent);
      const { turnItem: card } = yield* opened.takeEvent(itemOf("subagent", "running"));
      host.refuseConnection = true;
      yield* Effect.promise(() => host.dropConnection());
      const events = yield* opened.takeUntil(isTerminal);
      assert.equal(events.find(isTerminal)?.status, "failed");
      assert.deepEqual(
        events.filter(itemOf("subagent")).map((e) => e.turnItem.status),
        [],
      );
      assert.deepEqual(
        events.filter(isSubagent).map((e) => e.subagent.status),
        [],
      );
      const retry = yield* opened.runtime
        .resumeThread({
          providerThread: opened.providerThread,
          knownChildren: [{ parentThread: yield* appThread(), subagent, card }],
        })
        .pipe(Effect.result);
      assert.equal(retry._tag, "Failure");

      // A session opened later asks lume anew: refused while the refusal stands, attached after.
      const attach = Effect.gen(function* () {
        const runtime = yield* opened.adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make("provider-session-later"),
          modelSelection: { instanceId: INSTANCE_ID, model: "default" },
          runtimePolicy,
        });
        return yield* runtime.resumeThread({ providerThread: opened.providerThread });
      }).pipe(Effect.scoped, Effect.result);
      const refused = yield* attach;
      assert.include(JSON.stringify(refused), "Incompatible protocol");
      host.refuseConnection = false;
      assert.equal((yield* attach)._tag, "Success");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads the turns T3 stored only for a thread whose Session it does not hold", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      let reads = 0;
      const load = {
        providerThread: opened.providerThread,
        storedTurns: Effect.sync(() => {
          reads += 1;
          return { providerTurns: [], cut: [] };
        }),
      };
      yield* opened.runtime.resumeThread(load);
      assert.equal(reads, 0);

      const later = yield* opened.adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: ProviderSessionId.make("provider-session-later"),
        modelSelection: { instanceId: INSTANCE_ID, model: "default" },
        runtimePolicy,
      });
      yield* later.resumeThread(load);
      assert.equal(reads, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles a card on resume for a child that ended while T3 was closed", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const prior = yield* detachFromRunningChild(host);
      assert.equal(prior.known.subagent.durable, true);
      prior.child.write((log) => {
        const task = log.send("Survey the files");
        log.start(task);
        log.step(task, "final", ["Three files"]);
        log.end(task);
      });

      const reopened = yield* open(host, prior.providerThread);
      const sends = host.session().sends.length;
      yield* reopened.runtime.resumeThread({
        providerThread: reopened.providerThread,
        knownChildren: [{ parentThread: yield* appThread(), ...prior.known }],
      });
      const events = yield* reopened.takeUntil(itemOf("subagent", "completed"));
      const card = events.findLast(itemOf("subagent"))!.turnItem;
      assert.equal(card.id, prior.known.card.id);
      assert.equal(card.runId, prior.known.card.runId);
      assert.equal(card.ordinal, prior.known.card.ordinal);
      assert.equal(card.result, "Three files");
      const subagent = events.findLast(isSubagent)!.subagent;
      assert.equal(subagent.id, prior.known.subagent.id);
      assert.equal(subagent.prompt, "Survey the files");
      assert.equal(subagent.status, "completed");
      const childText = events.filter(
        (event) =>
          itemOf("assistant_message")(event) &&
          event.turnItem.threadId === prior.known.subagent.childThreadId,
      );
      assert.equal(childText.length, 1);
      assert.isFalse(events.some((event) => event.type === "app_thread.created"));
      assert.equal(host.session().sends.length, sends);
      assert.isFalse(yield* reopened.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles the thread of a child whose card ended over a running thread", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const prior = yield* detachFromRunningChild(host);
      prior.child.write((log) => {
        const task = log.send("Survey the files");
        log.start(task);
        log.step(task, "final", ["Three files"]);
        log.end(task);
      });

      const reopened = yield* open(host, prior.providerThread);
      yield* reopened.runtime.resumeThread({
        providerThread: reopened.providerThread,
        knownChildren: [
          {
            parentThread: yield* appThread(),
            subagent: { ...prior.known.subagent, status: "completed" },
            card: { ...prior.known.card, status: "completed" },
          },
        ],
      });
      const childThreadId = prior.known.subagent.childThreadId!;
      const events = yield* reopened.takeUntil(itemOf("subagent", "completed"));
      assert.isTrue(events.some(settlesRoot(childThreadId, "completed")));
      assert.isFalse(yield* reopened.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the session busy on resume until a child still running ends", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const prior = yield* detachFromRunningChild(host);
      let task = "";
      prior.child.write((log) => {
        task = log.send("Survey the files");
        log.start(task);
        log.step(task, "model/0/0", ["Looking while T3 was closed."]);
      });

      const reopened = yield* open(host, prior.providerThread);
      yield* reopened.runtime.resumeThread({
        providerThread: reopened.providerThread,
        knownChildren: [{ parentThread: yield* appThread(), ...prior.known }],
      });
      yield* reopened.takeEvent(
        (event): event is Extract<Event, { type: "provider_thread.updated" }> =>
          isThread(event) && event.pendingBackgroundWork === true,
      );
      yield* reopened.takeEvent(
        (event): event is Extract<Event, { type: "turn_item.updated" }> =>
          itemOf("assistant_message")(event) &&
          event.turnItem.threadId === prior.known.subagent.childThreadId,
      );
      assert.isTrue(yield* reopened.runtime.hasPendingBackgroundWork!);

      prior.child.write((log) => {
        log.step(task, "model/1/0", ["Three files"]);
        log.end(task);
      });
      const done = yield* reopened.takeEvent(itemOf("subagent", "completed"));
      assert.equal(done.turnItem.id, prior.known.card.id);
      assert.include(done.turnItem.result, "Three files");
      assert.isFalse((yield* reopened.takeEvent(isThread)).pendingBackgroundWork);
      assert.isFalse(yield* reopened.runtime.hasPendingBackgroundWork!);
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
