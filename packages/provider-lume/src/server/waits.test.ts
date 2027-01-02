import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  isTerminal,
  itemOf,
  layerTest,
  open,
  sendTurn,
  type Event,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";

type RequestEvent = Extract<Event, { type: "runtime_request.updated" }>;
const requestIn =
  (status: RequestEvent["runtimeRequest"]["status"]) =>
  (event: Event): event is RequestEvent =>
    event.type === "runtime_request.updated" && event.runtimeRequest.status === status;

const FORM = {
  kind: "questions",
  markdown: "The deploy needs input.",
  questions: [
    {
      type: "choice",
      header: "Colour",
      prompt: "Which colour?",
      options: [{ label: "Red" }, { label: "Blue", description: "The calm one" }],
    },
    { type: "confirm", header: "Ship", prompt: "Ship it now?" },
    { type: "text", header: "Note", prompt: "Anything else?", optional: true },
  ],
};

/** A turn whose run asks FORM through a released `ask` Call, then ends. */
const asked = Effect.fnUntraced(function* () {
  const host = new TestLumeHost();
  const opened = yield* open(host);
  const { key } = yield* sendTurn(host, opened, 1);
  const session = host.session();
  const item = session.start(key);
  session.write((log) => {
    log.tool(item, "t1", "ask", FORM);
    log.release(item, "t1");
  });
  const wait = session.ask(item, "w1", FORM, "Deploy");
  session.write((log) => log.end(item));
  const request = yield* opened.takeEvent(requestIn("pending"));
  const form = yield* opened.takeEvent(itemOf("user_input_request"));
  yield* opened.takeEvent(isTerminal);
  return { host, opened, session, item, wait, request: request.runtimeRequest, form };
});

describe("lume questions", () => {
  it.effect("asks a questions wait as a user-input request and completes it with the answers", () =>
    Effect.gen(function* () {
      const { opened, session, wait, request, form } = yield* asked();
      assert.equal(request.kind, "user_input");
      assert.equal(form.turnItem.title, "Deploy");
      assert.deepEqual(
        form.turnItem.questions.map((question) => [question.id, question.options.length]),
        [
          ["q1", 2],
          ["q2", 2],
          ["q3", 0],
        ],
      );
      assert.match(form.turnItem.questions[0]!.question, /^The deploy needs input\./);
      // Lume takes only yes or no for a confirm, so T3 must not offer a free-text answer.
      assert.deepEqual(
        form.turnItem.questions.map((question) => question.allowCustomAnswer),
        [true, false, true],
      );

      yield* opened.runtime.respondToRuntimeRequest({
        requestId: request.id,
        answers: { q1: "Blue", q2: "Yes" },
      });
      assert.deepEqual(session.completions, [
        { wait, value: { answers: { "1": { selected: [1] }, "2": { confirmed: true } } } },
      ]);
      const resolved = yield* opened.takeEvent(requestIn("resolved"));
      assert.equal(resolved.runtimeRequest.id, request.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels the wait's Call when the user declines", () =>
    Effect.gen(function* () {
      const { opened, session, item, request } = yield* asked();
      yield* opened.runtime.respondToRuntimeRequest({ requestId: request.id, decision: "decline" });
      assert.deepEqual(
        session.cancels.map((cancel) => cancel.call),
        [`${item}/w1`],
      );
      const cancelled = yield* opened.takeEvent(requestIn("cancelled"));
      assert.equal(cancelled.runtimeRequest.id, request.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses an answer a question cannot take", () =>
    Effect.gen(function* () {
      const { opened, session, request } = yield* asked();
      const refused = yield* opened.runtime
        .respondToRuntimeRequest({ requestId: request.id, answers: { q1: "Red" } })
        .pipe(Effect.flip);
      assert.match(String(refused.cause), /Question 2 needs an answer/);
      assert.deepEqual(session.completions, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a still-open question as the same request after T3 attaches again", () =>
    Effect.gen(function* () {
      const { host, opened, request } = yield* asked();
      const again = yield* open(host, opened.providerThread);
      const reshown = yield* again.takeEvent(requestIn("pending"));
      assert.equal(reshown.runtimeRequest.id, request.id);
      assert.equal(reshown.runtimeRequest.responseCapability.type, "live");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
