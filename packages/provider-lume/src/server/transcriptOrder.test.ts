import { assert, describe, it } from "@effect/vitest";
import { recordedAt } from "@repo/transcript/testing";
import type { MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import {
  type Event,
  isTerminal,
  itemOf,
  layerTest,
  open,
  sendTurn,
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
      assert.equal(
        events.findLast(itemOf("assistant_message"))?.turnItem.text,
        "Answered in the gap",
      );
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
