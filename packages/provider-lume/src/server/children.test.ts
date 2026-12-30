import { assert, describe, it } from "@effect/vitest";
import { sessionCursor } from "@repo/session-model";
import { transcript } from "@repo/transcript";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  type Event,
  isTerminal,
  itemOf,
  layerTest,
  open,
  type Opened,
  sendTurn,
  THREAD_ID,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost, type TestLumeSession } from "./lumeHost.testkit.ts";

// How a child Session T3 shows stays true to what the child does after its first run ends.

const TASK = { key: "kernel/start", from: "parent" };
const FORM = {
  kind: "questions",
  questions: [{ type: "confirm", header: "Ship", prompt: "Ship it now?" }],
};

/** The `agent` Call `call` of the round `round`, as the kernel keys it in its run. */
const agentCall = (call: string, round = 1) => `tool/${round}/${call}`;

/** A turn whose run starts a child for each of `tasks` through one `agent` Call. */
const withChildren = Effect.fnUntraced(function* (...tasks: ReadonlyArray<string>) {
  const host = new TestLumeHost();
  const opened = yield* open(host);
  const { key } = yield* sendTurn(host, opened);
  const parent = host.session();
  const item = parent.start(key);
  parent.write((log) =>
    log.tool(item, agentCall("a"), "agent", {
      run: tasks.map((task) => ({ role: "worker", label: `Agent ${task}`, task })),
    }),
  );
  const children = tasks.map((_, index) => host.add(`child-${index + 1}`));
  for (const child of children) parent.bear(item, agentCall("a"), child.id);
  parent.write((log) =>
    log.settle(item, agentCall("a"), { status: "done", value: 1, text: "Started." }),
  );
  const cards: Array<Extract<OrchestrationV2TurnItem, { type: "subagent" }>> = [];
  for (const _ of tasks)
    cards.push((yield* opened.takeEvent(itemOf("subagent", "running"))).turnItem);
  return { host, opened, parent, item, children, cards };
});

const withChild = Effect.fnUntraced(function* () {
  const { children, cards, ...rest } = yield* withChildren("Run the tests");
  return { ...rest, child: children[0]!, card: cards[0]! };
});

/** A whole run of `child`: its input, one reply, and its end. */
const answers = (child: TestLumeSession, task: string, reply: string, key = TASK.key) =>
  child.write((log) => {
    const item = log.send(task, { ...TASK, key });
    log.start(item);
    log.step(item, `c${item}`, [reply]);
    log.end(item);
  });

/** `parent`'s run messages agents through the `agent` Call `call`. */
const messages = (
  parent: TestLumeSession,
  item: string,
  call: string,
  run: ReadonlyArray<{ readonly to: string; readonly task: string }>,
) =>
  parent.write((log) => {
    log.tool(item, agentCall(call, 2), "agent", { run: run.map((entry) => ({ ...entry })) });
    log.settle(item, agentCall(call, 2), { status: "done", value: 1, text: "Continued." });
  });

const cardsIn = (events: ReadonlyArray<Event>) =>
  events
    .filter(itemOf("subagent"))
    .map(({ turnItem }) => [turnItem.status, turnItem.prompt, turnItem.result]);
const repliesIn = (events: ReadonlyArray<Event>) =>
  events.filter(itemOf("assistant_message")).map(({ turnItem }) => turnItem.text);
const isReply = (text: string) => (event: Event) =>
  itemOf("assistant_message")(event) && event.turnItem.text === text;

/** Everything T3 is given up to a mark `parent`'s own run writes after what a test did before. */
const eventsUntilMark = (opened: Opened, parent: TestLumeSession, item: string) => {
  parent.write((log) => log.step(item, `mark-${log.events.length}`, ["Mark"]));
  return opened.takeUntil(isReply("Mark"));
};

/** What T3 is given until the child ends, as time passes. */
const untilEnd = Effect.fnUntraced(function* (opened: Opened) {
  yield* TestClock.adjust("2 seconds").pipe(Effect.forever, Effect.forkScoped);
  return yield* opened.takeUntil(
    (event) => itemOf("subagent")(event) && event.turnItem.status !== "running",
  );
});

describe("messages between lume agents", () => {
  const HEADING = "[c1.1 worker · Agent wrote]\n";
  const presentation = [{ source: "worker · Agent", context: [{ start: 0, end: HEADING.length }] }];

  it.effect("shows each as the sending agent's, linked to its thread, live and in a snapshot", () =>
    Effect.gen(function* () {
      const { opened, parent, item, child, card } = yield* withChild();
      const steer = (session: TestLumeSession, run: string, text: string, options: object) =>
        session.write((log) => {
          const sent = log.send(text, { delivery: "steer", ...options });
          log.steer(run, sent, `boundary/${sent}/joined/0`);
          log.consume(sent);
        });
      steer(parent, item, `${HEADING}Halfway.`, { from: child.id, presentation });
      let task = "";
      child.write((log) => {
        task = log.send("Run the tests", TASK);
        log.start(task);
      });
      steer(child, task, "Skip the slow ones.", { from: parent.id });

      const events = [
        ...(yield* eventsUntilMark(opened, parent, item)),
        ...(yield* eventsUntilMark(opened, child, task)),
      ];
      const shown = events
        .filter(itemOf("user_message"))
        .map(({ turnItem: { text, threadId, createdBy, senderThreadId } }) => [
          text,
          threadId,
          createdBy,
          senderThreadId,
        ]);
      const { childThreadId } = card;
      if (childThreadId === null) return assert.fail("The card has no thread.");
      assert.sameDeepMembers(shown, [
        ["Halfway.", THREAD_ID, "agent", childThreadId],
        ["Run the tests", childThreadId, "agent", THREAD_ID],
        ["Skip the slow ones.", childThreadId, "agent", THREAD_ID],
      ]);

      const snapshot = yield* opened.runtime.readThreadSnapshot({
        providerThread: opened.providerThread,
      });
      const message = snapshot.messages.find(({ text }) => text === "Halfway.");
      assert.deepEqual(
        [message?.role, message?.createdBy, message?.senderThreadId],
        ["user", "agent", card.childThreadId],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("links a message shown before its sender's thread was", () =>
    Effect.gen(function* () {
      const { host, opened, parent, item } = yield* withChild();
      const late = host.add("late");
      parent.write((log) => {
        log.tool(item, agentCall("b", 2), "agent", { run: [{ role: "worker", task: "Look" }] });
        const sent = log.send(`${HEADING}Halfway.`, {
          delivery: "steer",
          from: late.id,
          presentation,
        });
        log.steer(item, sent, "boundary/0/joined/0");
        log.consume(sent);
      });
      const before = yield* eventsUntilMark(opened, parent, item);
      const notice = before.find(itemOf("system_notice"))?.turnItem;
      assert.isDefined(notice);

      parent.bear(item, agentCall("b", 2), late.id);
      const { turnItem: card } = yield* opened.takeEvent(itemOf("subagent", "running"));
      const { turnItem: message } = yield* opened.takeEvent(itemOf("user_message"));
      assert.deepEqual(
        [message.id, message.ordinal, message.text, message.senderThreadId],
        [notice?.id, notice?.ordinal, "Halfway.", card.childThreadId ?? undefined],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("names a sender no thread shows in a notice", () =>
    Effect.gen(function* () {
      const { opened, parent, item } = yield* withChild();
      parent.write((log) => {
        const sent = log.send(`${HEADING}Halfway.`, {
          delivery: "steer",
          from: "gone",
          presentation,
        });
        log.steer(item, sent, "boundary/0/joined/0");
        log.consume(sent);
      });
      const events = yield* eventsUntilMark(opened, parent, item);
      assert.equal(
        events.find(itemOf("system_notice"))?.turnItem.message,
        "From worker · Agent\nHalfway.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("Stop on one lume agent", () => {
  const aborted = { failure: { kind: "aborted", message: "Stopped.", retryable: false } } as const;

  it.effect("stops that agent alone, and shows the end its transcript records", () =>
    Effect.gen(function* () {
      const { opened, parent, children, cards } = yield* withChildren("one", "two");
      const [first, second] = children;
      const tasks = children.map((child) => {
        let task = "";
        child.write((log) => {
          task = log.send("Work", TASK);
          log.start(task);
        });
        return task;
      });
      const stopped = yield* opened.runtime.stopSubagent!({
        providerThread: opened.providerThread,
        nativeTaskId: first!.id,
      });
      assert.equal(stopped, undefined);
      assert.deepEqual(first!.stops, ["Stopped from T3 Code."]);
      assert.deepEqual([...second!.stops, ...parent.stops, ...parent.aborted], []);

      first!.write((log) => log.end(tasks[0]!, aborted));
      const events = yield* untilEnd(opened);
      const last = events.findLast(itemOf("subagent"))!.turnItem;
      assert.deepEqual([last.id, last.status], [cards[0]!.id, "interrupted"]);
      assert.isFalse(events.some(isTerminal));

      const again = yield* opened.runtime.stopSubagent!({
        providerThread: opened.providerThread,
        nativeTaskId: first!.id,
      });
      assert.equal(again?.status, "cancelled");
      assert.equal(first!.stops.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("leaves a task given after the Stop alone, and refuses an agent it does not know", () =>
    Effect.gen(function* () {
      const { opened, child } = yield* withChild();
      yield* opened.runtime.stopSubagent!({
        providerThread: opened.providerThread,
        nativeTaskId: child.id,
        requestedAt: DateTime.makeUnsafe(-1),
      });
      assert.deepEqual(child.stops, []);
      const unknown = yield* opened.runtime.stopSubagent!({
        providerThread: opened.providerThread,
        nativeTaskId: "child-9",
      }).pipe(Effect.result);
      assert.equal(unknown._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("a lume agent that pauses", () => {
  it.effect.each([{ link: "kept" }, { link: "dropped" }])(
    "runs until the Call it released is answered, its link $link",
    ({ link }) =>
      Effect.gen(function* () {
        const { host, opened, parent, item, child, card } = yield* withChild();
        let task = "";
        child.write((log) => {
          task = log.send("Run the tests", TASK);
          log.start(task);
          log.status("running");
          log.tool(task, "job", "bash", { command: "bun test" });
          log.release(task, "job");
          log.step(task, "c1", ["Waiting for the tests."]);
          log.end(task);
        });
        yield* opened.takeUntil(isReply("Waiting for the tests."));
        if (link === "dropped") {
          yield* Effect.promise(() => host.dropConnection());
          yield* Effect.promise(() => child.unread());
        }
        child.write((log) => log.status("waiting"));
        assert.deepEqual(cardsIn(yield* eventsUntilMark(opened, parent, item)), []);
        assert.isTrue(yield* opened.runtime.hasPendingBackgroundWork!);

        child.write((log) => {
          log.status("running");
          log.settle(task, "job", { status: "done", value: 1, text: "red" });
          const result = log.result(`${task}/job`);
          log.startLinked(result, task, "job");
          log.step(result, "c2", ["Two tests fail."]);
          log.end(result);
        });
        yield* opened.takeUntil(isReply("Two tests fail."));
        if (link === "dropped") {
          yield* Effect.promise(() => host.dropConnection());
          yield* Effect.promise(() => child.unread());
        }
        child.write((log) => log.status("idle"));
        const done = yield* opened.takeEvent(itemOf("subagent"));
        assert.equal(done.turnItem.id, card.id);
        assert.equal(done.turnItem.status, "completed");
        assert.equal(done.turnItem.result, "Two tests fail.");
        yield* Effect.promise(() => child.unread());
        assert.isFalse(yield* opened.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("runs over the moment its Session is idle before a result it waited for starts", () =>
    Effect.gen(function* () {
      const { opened, parent, item, child } = yield* withChild();
      const info = child.info.bind(child);
      child.info = () => ({ ...info(), pending: 1 });
      let task = "";
      child.write((log) => {
        task = log.send("Run the tests", TASK);
        log.start(task);
        log.tool(task, "job", "bash", { command: "bun test" });
        log.release(task, "job");
        log.step(task, "c1", ["Waiting for the tests."]);
        log.settle(task, "job", { status: "done", value: 0, text: "green" });
        log.end(task);
        log.status("idle");
      });
      yield* opened.takeUntil(isReply("Waiting for the tests."));
      assert.deepEqual(cardsIn(yield* eventsUntilMark(opened, parent, item)), []);
      child.info = info;
      child.write((log) => {
        const result = log.result(`${task}/job`);
        log.status("running");
        log.startLinked(result, task, "job");
        log.step(result, "c2", ["All pass."]);
        log.end(result);
        log.status("idle");
      });
      assert.equal(
        (yield* opened.takeEvent(itemOf("subagent"))).turnItem.result,
        "All pass.",
        "the answer comes from the run that got the result",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ends on a result no run takes any more", () =>
    Effect.gen(function* () {
      const { opened, child } = yield* withChild();
      const info = child.info.bind(child);
      child.info = () => ({ ...info(), pending: 1 });
      answers(child, "Run the tests", "Green.");
      assert.deepEqual(cardsIn(yield* untilEnd(opened)), [
        ["completed", "Run the tests", "Green."],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("runs while a Call it released does, on a host that tells no status", () =>
    Effect.gen(function* () {
      const { opened, parent, item, child } = yield* withChild();
      let task = "";
      child.write((log) => {
        task = log.send("Run the tests", TASK);
        log.start(task);
        log.tool(task, "server", "bash", { command: "serve" });
        log.release(task, "server");
        log.detach(task, "server");
        log.tool(task, "job", "bash", { command: "bun test" });
        log.release(task, "job");
        log.step(task, "c1", ["Waiting for the tests."]);
        log.end(task);
      });
      yield* opened.takeUntil(isReply("Waiting for the tests."));
      assert.deepEqual(cardsIn(yield* eventsUntilMark(opened, parent, item)), []);
      // Nobody waits for the detached one, so the agent ends without it.
      child.write((log) => log.settle(task, "job", { status: "done", value: 0, text: "green" }));
      yield* opened.takeEvent(itemOf("subagent", "completed"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("a lume agent its caller continues", () => {
  it.effect("shows the next task, its work and its answer under the turn that continued it", () =>
    Effect.gen(function* () {
      const { host, opened, parent, item, children, cards } = yield* withChildren("one", "two");
      const [first, second] = children as [TestLumeSession, TestLumeSession];
      answers(first, "one", "First answer.");
      yield* opened.takeEvent(itemOf("subagent", "completed"));
      answers(second, "two", "Second answer.");
      yield* opened.takeEvent(itemOf("subagent", "completed"));
      parent.write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);
      yield* Effect.promise(() => Promise.all([first.unread(), second.unread()]));

      let firstReads = 0;
      const handle = first.handle.bind(first);
      first.handle = () => {
        firstReads += 1;
        return handle();
      };
      yield* sendTurn(host, opened, 2);
      const next = parent.start(parent.sends.at(-1)!.key);
      let more = "";
      second.write((log) => {
        more = log.send("Now lint", { ...TASK, key: "kernel/own/2" });
        log.start(more);
      });
      messages(parent, next, "b", [{ to: `${item}.1.a.2`, task: "Now lint" }]);
      const reopened = yield* opened.takeUntil(itemOf("user_message"));
      const card = reopened.findLast(itemOf("subagent"))!.turnItem;
      const { id, ordinal, childThreadId } = cards[1]!;
      assert.deepEqual(
        [card.id, card.ordinal, card.childThreadId, card.status, card.prompt, card.result],
        [id, ordinal, childThreadId, "running", "Now lint", null],
      );
      // The card comes first: the run it names takes the thread over from it.
      assert.equal(card.runId, "run:lume:2");
      const shown = reopened.findIndex((event) => event.type === "subagent.updated");
      const thread = reopened.findIndex(
        (event) => event.type === "node.updated" && event.node.threadId === childThreadId,
      );
      assert.isTrue(shown >= 0 && shown < thread);
      assert.isNull(card.completedAt);
      const task = reopened.findLast(itemOf("user_message"))!.turnItem;
      assert.deepEqual([task.text, task.threadId], ["Now lint", childThreadId]);

      parent.write((log) => log.end(next));
      yield* opened.takeEvent(isTerminal);
      assert.isTrue(yield* opened.runtime.hasPendingBackgroundWork!);
      second.write((log) => {
        log.step(more, "c2", ["Lint is clean."]);
        log.end(more);
      });
      const events = yield* opened.takeUntil(itemOf("subagent", "completed"));
      assert.deepEqual(repliesIn(events), ["Lint is clean."]);
      assert.equal(events.findLast(itemOf("subagent"))?.turnItem.result, "Lint is clean.");
      yield* Effect.promise(() => second.unread());
      assert.isFalse(yield* opened.runtime.hasPendingBackgroundWork!);
      assert.equal(firstReads, 0, "an agent the Call does not name is not read again");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows an agent's agent continued by its path, in the thread it belongs to", () =>
    Effect.gen(function* () {
      const { host, opened, parent, item, child, card } = yield* withChild();
      const nested = host.add("nested-1");
      let task = "";
      child.write((log) => {
        task = log.send("Run the tests", TASK);
        log.start(task);
        log.tool(task, agentCall("x/y"), "agent", { run: [{ role: "worker", task: "Dig" }] });
      });
      child.bear(task, agentCall("x/y"), nested.id);
      child.write((log) => {
        log.settle(task, agentCall("x/y"), { status: "done", value: 1, text: "Started." });
        log.step(task, "c1", ["Delegated."]);
        log.end(task);
      });
      answers(nested, "Dig", "Dug.");
      const ended = new Set<string>();
      yield* opened.takeUntil((event) => {
        if (itemOf("subagent", "completed")(event)) ended.add(event.turnItem.id);
        return ended.size === 2;
      });
      answers(nested, "Dig on", "Dug on.", "kernel/own/2");
      messages(parent, item, "b", [{ to: `${item}.1.a.1/${task}.1.x%2Fy.1`, task: "Dig on" }]);
      const events = yield* opened.takeUntil(itemOf("subagent", "completed"));
      const shown = events.filter(itemOf("subagent")).map(({ turnItem }) => turnItem);
      assert.deepEqual(
        shown.map(({ threadId, runId, status, result }) => [threadId, runId, status, result]),
        [
          [card.childThreadId, null, "running", null],
          [card.childThreadId, null, "completed", "Dug on."],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // The two transcripts reach T3 on streams of their own.
  it.effect.each([{ order: "before" }, { order: "after" }])(
    "shows both tasks when T3 reads the continuation $order the first one's end",
    ({ order }) =>
      Effect.gen(function* () {
        const { host, opened, parent, item, child } = yield* withChild();
        const continuation = [{ to: `${item}.1.a.1`, task: "Now lint" }];
        const both = () => {
          answers(child, "Run the tests", "Green.");
          answers(child, "Now lint", "Lint is clean.", "kernel/own/2");
        };
        const events = child.events.bind(child);
        let readers = 0;
        /** The first reader lags: it gets nothing from the second task on. */
        child.events = async function* (options) {
          const lags = (readers += 1) === 1;
          for await (const event of events(options)) {
            if (lags && event.type === "inbox" && event.item.key === "kernel/own/2")
              return await new Promise((end) => options?.signal?.addEventListener("abort", end));
            yield event;
          }
        };
        yield* Effect.promise(() => host.dropConnection());
        yield* eventsUntilMark(opened, parent, item);
        if (order === "after") both();
        else messages(parent, item, "b", continuation);
        const early = yield* eventsUntilMark(opened, parent, item);
        if (order === "after") messages(parent, item, "b", continuation);
        else both();
        const last = yield* opened.takeUntil(
          (event) => itemOf("subagent", "completed")(event) && event.turnItem.prompt === "Now lint",
        );
        const seen = [...early, ...last];
        assert.deepEqual(cardsIn(seen), [
          ["completed", "Run the tests", "Green."],
          ["running", "Now lint", null],
          ["completed", "Now lint", "Lint is clean."],
        ]);
        assert.deepEqual(
          repliesIn(seen).filter((text) => text !== "Mark"),
          ["Green.", "Lint is clean."],
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "reads its finished agents again for a name T3 does not know, and changes nothing",
    () =>
      Effect.gen(function* () {
        const { host, opened, parent, item, child } = yield* withChild();
        answers(child, "Run the tests", "Green.");
        yield* opened.takeEvent(itemOf("subagent", "completed"));
        yield* Effect.promise(() => child.unread());
        let reads = 0;
        const readAgain = Promise.withResolvers<void>();
        const events = child.events.bind(child);
        child.events = async function* (options) {
          reads += 1;
          try {
            yield* events(options);
          } finally {
            readAgain.resolve();
          }
        };
        messages(parent, item, "b", [{ to: "$parent", task: "Done" }]);
        assert.deepEqual(cardsIn(yield* eventsUntilMark(opened, parent, item)), []);
        assert.equal(reads, 0);
        messages(parent, item, "c", [{ to: "c39.1", task: "More" }]);
        const seen = [...(yield* eventsUntilMark(opened, parent, item))];
        yield* Effect.promise(() => readAgain.promise);
        seen.push(...(yield* eventsUntilMark(opened, parent, item)));
        assert.deepEqual(cardsIn(seen), []);
        assert.isFalse(yield* opened.runtime.hasPendingBackgroundWork!);
        assert.equal(host.sessions.size, 2);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("a lume agent that asks", () => {
  /** The child of `withChild` asks FORM and waits for the answer. */
  const asking = Effect.fnUntraced(function* () {
    const setup = yield* withChild();
    const { child, opened } = setup;
    let task = "";
    child.write((log) => {
      task = log.send("Run the tests", TASK);
      log.start(task);
    });
    const wait = child.ask(task, "w1", FORM, "Release");
    child.write((log) => log.status("waiting"));
    const events = yield* opened.takeUntil(itemOf("subagent"));
    const request = events.find((event) => event.type === "runtime_request.updated")!;
    assert(request.type === "runtime_request.updated");
    return { ...setup, task, wait, events, request };
  });

  it.effect("shows its question on the thread, waits, and goes on with the answer", () =>
    Effect.gen(function* () {
      const { opened, parent, child, card, task, wait, events, request } = yield* asking();
      assert.equal(request.threadId, THREAD_ID);
      // Bound to no run or turn, so T3 keeps it after the turn that started the agent ended.
      assert.isNull(request.runtimeRequest.providerTurnId);
      const form = events.find(itemOf("user_input_request"))!.turnItem;
      assert.deepEqual([form.threadId, form.runId, form.title], [THREAD_ID, null, "Release"]);
      assert.equal(form.questions[0]?.question, "Agent Run the tests asks:\n\nShip it now?");
      const waiting = events.findLast(itemOf("subagent"))!.turnItem;
      assert.deepEqual([waiting.id, waiting.status], [card.id, "waiting"]);
      assert.isNull(waiting.completedAt);

      yield* opened.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        answers: { q1: "Yes" },
      });
      assert.deepEqual(child.completions, [
        { wait, value: { answers: { "1": { confirmed: true } } } },
      ]);
      assert.deepEqual(parent.completions, []);
      const resumed = yield* opened.takeUntil(itemOf("subagent"));
      assert.isTrue(resumed.some(itemOf("user_input_request", "completed")));
      assert.equal(resumed.findLast(itemOf("subagent"))?.turnItem.status, "running");
      child.write((log) => {
        log.step(task, "c1", ["Shipped."]);
        log.end(task);
        log.status("idle");
      });
      const done = yield* opened.takeEvent(itemOf("subagent"));
      assert.deepEqual([done.turnItem.status, done.turnItem.result], ["completed", "Shipped."]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tells the thread's own question from an agent's with the same Call id", () =>
    Effect.gen(function* () {
      const { opened, parent, item, child, request } = yield* asking();
      const wait = parent.ask(item, "w1", FORM);
      const own = yield* opened.takeEvent(
        (event): event is Extract<Event, { type: "runtime_request.updated" }> =>
          event.type === "runtime_request.updated",
      );
      assert.notEqual(own.runtimeRequest.id, request.runtimeRequest.id);
      yield* opened.runtime.respondToRuntimeRequest({
        requestId: own.runtimeRequest.id,
        decision: "decline",
      });
      assert.equal(parent.cancels.length, 1);
      assert.deepEqual([wait === "", child.cancels.length], [false, 0]);
      yield* opened.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        decision: "decline",
      });
      assert.equal(child.cancels.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("a lume agent's history", () => {
  /** Serves `child` as a host does: its latest turn live, the ones before it as pages. */
  const serveWindow = (child: TestLumeSession, page: () => Promise<void>) => {
    const folded = () => {
      const state = transcript.initial();
      for (const event of child.log.events) transcript.step(state, event);
      return state;
    };
    const handle = child.handle.bind(child);
    child.handle = () => ({
      ...handle(),
      watch: async function* (options) {
        let { after } = options;
        if (after === undefined) {
          const { saved, earlier } = transcript.window!(folded(), 1);
          after = child.log.events.map(sessionCursor).findLast((cursor) => cursor !== undefined);
          const { name: fold, version } = transcript;
          yield {
            snapshot: {
              v: 1,
              fold,
              version,
              state: saved,
              ...(after === undefined ? {} : { after }),
              ...(earlier === undefined ? {} : { earlier }),
            },
          };
        }
        for await (const event of child.events({
          ...(after === undefined ? {} : { after }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }))
          yield { event };
      },
      page: async ({ before, bytes }) => {
        await page();
        return transcript.page!(folded(), before, bytes ?? 2 ** 20)!;
      },
    });
  };

  /** A running child whose first turn is before the live window. */
  const longChild = Effect.fnUntraced(function* (page: (host: TestLumeHost) => Promise<void>) {
    const host = new TestLumeHost();
    const opened = yield* open(host);
    const { key } = yield* sendTurn(host, opened);
    const parent = host.session();
    const item = parent.start(key);
    const child = host.add("child-1");
    answers(child, "Build", "Built.");
    answers(child, "Run the tests", "Green.", "kernel/own/2");
    let task = "";
    child.write((log) => {
      task = log.send("Now lint", { ...TASK, key: "kernel/own/3" });
      log.start(task);
      log.status("running");
    });
    serveWindow(child, () => page(host));
    parent.write((log) => log.tool(item, "t1", "agent", { prompt: "Build" }));
    parent.bear(item, "t1", child.id);
    yield* opened.takeEvent(itemOf("subagent", "running"));
    const finish = () =>
      child.write((log) => {
        log.step(task, "c2", ["Lint is clean."]);
        log.end(task);
        log.status("idle");
      });
    return { host, opened, finish };
  });

  it.effect.each([{ failure: "the link drops" }, { failure: "lume refuses it" }])(
    "is read again when $failure during the read",
    ({ failure }) =>
      Effect.gen(function* () {
        let reads = 0;
        const { opened, finish } = yield* longChild(async (host) => {
          reads += 1;
          if (reads > 1) return;
          if (failure === "the link drops") await host.dropConnection();
          throw new Error("No page this time.");
        });
        finish();
        const events = yield* untilEnd(opened);
        assert.isFalse(events.some(itemOf("subagent", "failed")));
        assert.deepEqual(repliesIn(events), ["Built.", "Green.", "Lint is clean."]);
        assert.deepEqual(cardsIn(events).at(-1), ["completed", "Now lint", "Lint is clean."]);
        assert.isAbove(reads, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not fail an agent whose earlier turns lume never gives", () =>
    Effect.gen(function* () {
      const { opened, finish } = yield* longChild(() => Promise.reject(new Error("No pages.")));
      finish();
      const events = yield* untilEnd(opened);
      assert.deepEqual(repliesIn(events), ["Green.", "Lint is clean."]);
      assert.deepEqual(cardsIn(events).at(-1), ["completed", "Now lint", "Lint is clean."]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
