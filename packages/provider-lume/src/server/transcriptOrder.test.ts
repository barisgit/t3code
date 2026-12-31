import { assert, describe, it } from "@effect/vitest";
import { recordedAt } from "@repo/transcript/testing";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import {
  type Event,
  isTerminal,
  itemOf,
  layerTest,
  open,
  sendTurn,
  THREAD_ID,
  type TurnItemEvent,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";

const QUESTIONS = {
  kind: "questions",
  questions: [{ type: "confirm", header: "Ship", prompt: "Ship it now?" }],
};

const isSessionStatus =
  (status: string) =>
  (event: Event): event is Extract<Event, { type: "provider_session.updated" }> =>
    event.type === "provider_session.updated" && event.providerSession.status === status;

const ordinalOf = (events: ReadonlyArray<Event>, type: TurnItemEvent["turnItem"]["type"]) =>
  events.find(itemOf(type))?.turnItem.ordinal ?? Number.NaN;

describe("lume transcript order and status", () => {
  it.effect("omits runtime instructions from an image-only snapshot", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      host.session().write((log) => {
        const item = log.send(
          {
            role: "user",
            content: [
              { type: "image", url: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png" },
              { type: "text", text: "<runtime_info>lume</runtime_info>" },
            ],
          },
          { key: "t3:runtime:v1:image" },
        );
        log.start(item);
        log.end(item);
      });
      const snapshot = yield* opened.runtime.readThreadSnapshot({
        providerThread: opened.providerThread,
      });
      assert.deepEqual(snapshot.messages, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps delegated tasks agent-authored in conversation snapshots", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      host.session().write((log) => {
        const task = log.send("Build", { key: "kernel/start", from: "parent" });
        log.start(task);
        log.end(task);
      });
      const snapshot = yield* opened.runtime.readThreadSnapshot({
        providerThread: opened.providerThread,
      });
      assert.deepEqual(
        snapshot.messages.map(({ role, createdBy, text }) => [role, createdBy, text]),
        [["user", "agent", "Build"]],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "replays only human input as user, with steers between replies and reports on their tools",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { key } = yield* sendTurn(host, opened);
        const session = host.session();
        const item = session.start(key);
        const literal = "<runtime_info>Background job completed";
        session.write((log) => {
          log.tool(item, "job", "bash", { command: "ls" });
          log.settle(item, "job", { status: "done", value: 0, text: "file.txt" });
          log.step(item, "c1", ["First"]);
          const steer = log.send(
            {
              prompt: {
                content: [
                  { type: "text", text: "file.txt" },
                  { type: "image", url: "file:///image" },
                  { type: "text", text: `ctx${literal}` },
                ],
              },
            },
            { delivery: "steer" },
          );
          const report = { source: "bash", report: { record: `${item}/job` } };
          log.inputPresentation({
            v: 1,
            item: steer,
            key: `k${steer}`,
            parts: [report, { context: [{ start: 0, end: 3 }] }],
          });
          log.steer(item, steer, "boundary/0/joined/0");
          log.consume(steer);
          log.step(item, "c2", ["Second"]);
          log.end(item);
          const wake = log.send("file.txt");
          log.start(wake);
          log.step(wake, "c3", ["After wake"]);
          log.end(wake);
          const ext = log.send("Review", { from: "reviewer" });
          log.start(ext);
          log.end(ext);
          log.inputPresentation({ v: 1, item: wake, key: `k${wake}`, parts: [report] });
        });
        const live = yield* opened.takeUntil(isTerminal);
        assert.deepEqual(
          live
            .filter(itemOf("user_message"))
            .map(({ turnItem }) => [turnItem.inputIntent, turnItem.text]),
          [["steer", literal]],
        );
        const resumed = yield* open(host, opened.providerThread);
        const snapshot = yield* resumed.runtime.readThreadSnapshot({
          providerThread: resumed.providerThread,
        });
        assert.deepEqual(
          snapshot.messages.map(({ role, text }) => [role, text]),
          [
            ["user", "Hello lume"],
            ["assistant", "First"],
            ["user", literal],
            ["assistant", "Second"],
            ["assistant", "After wake"],
            ["system", "From reviewer\nReview"],
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "adopts a running T3 turn after restart without echoing its prompt or joined steer",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const first = yield* open(host);
        const { key, providerTurn } = yield* sendTurn(host, first);
        const session = host.session();
        const item = session.start(key);
        yield* first.runtime.steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run:lume:1"),
          providerThread: first.providerThread,
          providerTurnId: providerTurn.id,
          message: {
            messageId: MessageId.make("message:steer"),
            text: "Already shown",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* first.takeUntil(
          (event) => event.type === "steer.updated" && event.status === "completed",
        );
        const steer = session.sends.at(-1)!;
        assert.equal(steer.delivery, "steer");
        session.write((log) => {
          log.steer(item, steer.item, "boundary/0/joined/0");
          log.consume(steer.item);
        });
        const resumed = yield* open(host, first.providerThread);
        const offer = yield* Queue.take(resumed.continuations);
        yield* sendTurn(host, resumed, 2, { wake: offer.messageId as MessageId });
        session.write((log) => {
          log.step(item, "c-after", ["Finished"]);
          log.end(item);
        });
        const events = yield* resumed.takeUntil(isTerminal);
        assert.deepEqual(
          events.filter(itemOf("user_message")).map((e) => e.turnItem.text),
          [],
        );
        assert.equal(events.findLast(itemOf("assistant_message"))?.turnItem.text, "Finished");
        const snapshot = yield* resumed.runtime.readThreadSnapshot({
          providerThread: resumed.providerThread,
        });
        assert.deepEqual(
          snapshot.messages.filter((m) => m.role === "user").map((m) => m.text),
          ["Hello lume", "Already shown"],
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers a run that started and ended while the link was down", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);

      yield* Effect.promise(() => host.dropConnection());
      session.write((log) => {
        const other = log.send("From another client");
        log.start(other);
        log.step(other, "c1", ["Answered in the gap"]);
        log.end(other);
      });
      const offer = yield* Queue.take(opened.continuations);
      yield* sendTurn(host, opened, 2, { wake: offer.messageId as MessageId });
      const events = yield* opened.takeUntil(isTerminal);
      assert.equal(events.find(itemOf("user_message"))?.turnItem.text, "From another client");
      assert.equal(
        events.findLast(itemOf("assistant_message"))?.turnItem.text,
        "Answered in the gap",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts two wakes that ended before T3 took the first, each once and in order", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        for (const job of ["a", "b"]) {
          log.tool(item, job, "build");
          log.release(item, job);
        }
        log.end(item);
      });
      yield* opened.takeEvent(isTerminal);
      session.write((log) => {
        for (const job of ["a", "b"]) {
          log.settle(item, job, { status: "done", value: 0, text: job });
          const result = log.result(`${item}/${job}`);
          log.startLinked(result, item, job);
          log.step(result, `c-${job}`, [`Result ${job}`]);
          log.end(result);
        }
      });
      const seen: Array<string> = [];
      for (const ordinal of [2, 3]) {
        const offer = yield* Queue.take(opened.continuations);
        yield* sendTurn(host, opened, ordinal, { wake: offer.messageId as MessageId });
        const events = yield* opened.takeUntil(isTerminal);
        seen.push(...events.filter(itemOf("assistant_message")).map((e) => e.turnItem.text));
      }
      assert.deepEqual(seen, ["Result a", "Result b"]);
      assert.equal(yield* Queue.size(opened.continuations), 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a notice the host recorded where the run recorded it", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.notice(item, "Model X is out of quota; using model Y.");
        log.step(item, "c1", ["Hi"]);
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);
      const notice = events.find(itemOf("system_notice"));
      assert.equal(notice?.turnItem.message, "Model X is out of quota; using model Y.");
      assert.isBelow(ordinalOf(events, "system_notice"), ordinalOf(events, "assistant_message"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says that lume cut a long output, and shows a value given without text", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.tool(item, "t1", "bash", { command: "cat big" });
        log.settle(item, "t1", { status: "done", value: 0, text: "x".repeat(200_000) });
        log.tool(item, "t2", "lookup", {});
        log.settle(item, "t2", { status: "done", value: { answer: 42 } });
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);
      const cut = events.findLast(itemOf("command_execution"))?.turnItem.output ?? "";
      assert.isBelow(cut.length, 200_000);
      assert.match(cut, /x\n\n\[Output cut here; it is 200000 bytes long\.\]$/);
      assert.include(String(events.findLast(itemOf("dynamic_tool"))?.turnItem.output), "42");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers no run that had ended before T3 attached", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const first = yield* open(host);
      host.session().write((log) => {
        const other = log.send("Old history");
        log.start(other);
        log.end(other);
      });

      const second = yield* open(host, first.providerThread);
      const { key } = yield* sendTurn(host, second, 2);
      const item = host.session().start(key);
      host.session().write((log) => log.end(item));
      yield* second.takeEvent(isTerminal);
      assert.equal(yield* Queue.size(second.continuations), 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows the Session waiting while its run awaits a wait", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      session.start(key);
      session.write((log) => log.status("waiting"));
      yield* opened.takeEvent(isSessionStatus("waiting"));
      session.write((log) => log.status("running"));
      yield* opened.takeEvent(isSessionStatus("running"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("places a question after the text its run wrote before it", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.step(item, "c1", ["Let me ask first."]));
      session.ask(item, "w1", QUESTIONS);
      const events = yield* opened.takeUntil(itemOf("user_input_request"));
      assert.isBelow(
        ordinalOf(events, "assistant_message"),
        ordinalOf(events, "user_input_request"),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts a waiting wake as waiting, its question after the text before it", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const first = session.start(key);
      session.write((log) => log.end(first));
      yield* opened.takeEvent(isTerminal);

      let other = "";
      session.write((log) => {
        other = log.send("From another client");
        log.start(other);
        log.step(other, "c1", ["Let me ask first."]);
      });
      session.ask(other, "w1", QUESTIONS);
      session.write((log) => log.status("waiting"));
      yield* opened.takeEvent(itemOf("user_input_request"));
      const offer = yield* Queue.take(opened.continuations);

      yield* sendTurn(host, opened, 2, { wake: offer.messageId as MessageId });
      const events = yield* opened.takeUntil(itemOf("user_input_request"));
      assert.isBelow(
        ordinalOf(events, "assistant_message"),
        ordinalOf(events, "user_input_request"),
      );
      assert.equal(opened.runtime.providerSession.status, "waiting");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("places live thinking before the text it stands before", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.stepIntent(item, "c1");
        log.reasoning(item, "c1", 0, "Weighing it", { startedAt: recordedAt(3) });
        log.batch(item, "c1", 0, "Hi");
      });
      const events = yield* opened.takeUntil(
        (event) => itemOf("assistant_message")(event) || itemOf("reasoning")(event),
      );
      const more = yield* opened.takeUntil(
        (event) => itemOf("assistant_message")(event) || itemOf("reasoning")(event),
      );
      const both = [...events, ...more];
      assert.isBelow(ordinalOf(both, "reasoning"), ordinalOf(both, "assistant_message"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
