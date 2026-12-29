import { assert, describe, it } from "@effect/vitest";
import { inputTexts } from "@repo/transcript";
import { RemoteError } from "@repo/wire";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  INSTANCE_ID,
  isBound,
  isTerminal,
  itemOf,
  layerTest,
  open,
  runClock,
  sendTurn,
  startTurn,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";
import { lumeSlashCommands } from "./slashCommands.ts";

const skilledHost = () => {
  const host = new TestLumeHost();
  host.skills = { user: ["teach", "report"], session: ["teach", "repo-development"] };
  return host;
};

describe("lume slash commands", () => {
  it.effect("lists compaction and the user's skills without a thread's turn", () =>
    Effect.gen(function* () {
      const { catalog } = yield* open(skilledHost());
      const read = yield* SubscriptionRef.changes(catalog).pipe(
        Stream.filter((entry) => entry !== undefined),
        Stream.runHead,
      );
      assert.deepEqual(
        lumeSlashCommands(read._tag === "Some" ? read.value.skills : []).map(({ name }) => name),
        ["compact", "skill:teach", "skill:report"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("asks the agent to use a skill of the thread's project, with its arguments", () =>
    Effect.gen(function* () {
      const host = skilledHost();
      const opened = yield* open(host);
      yield* sendTurn(host, opened, 1, { text: "/skill:repo-development fix the\nmenu" });
      const [text] = inputTexts(host.session().sends[0]!.input);
      assert.match(text ?? "", /^Use skill repo-development\..*\n\nfix the\nmenu$/s);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends nothing for a skill the thread's role does not select", () =>
    Effect.gen(function* () {
      const host = skilledHost();
      const opened = yield* open(host);
      const error = yield* startTurn(opened, 1, { text: "/skill:report" }).pipe(Effect.flip);
      assert.match(knownProviderFailureMessage(error) ?? "", /no skill report/);
      assert.equal(host.session().sends.length, 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { text: "/compact", focus: {} },
    { text: "/compact keep the API", focus: { focus: "keep the API" } },
  ])("runs $text as lume's own compaction, in the turn that asked", ({ text, focus }) =>
    Effect.gen(function* () {
      const host = skilledHost();
      const opened = yield* open(host);
      const session = host.session();
      session.compactReply = { status: "compacted", tokensBefore: 9_000, tokensAfter: 1_000 };
      yield* startTurn(opened, 1, { text });
      const events = yield* opened.takeUntil(isTerminal);
      assert.equal(events.find(isTerminal)?.status, "completed");
      assert.equal(session.sends.length, 0);
      const { key, ...asked } = session.compacts[0]!;
      assert.isString(key);
      assert.deepEqual(asked, focus);
      const saved = events.filter(itemOf("compaction")).at(-1)?.turnItem;
      assert.equal(saved?.beforeTokenCount, 9_000);
      assert.equal(saved?.afterTokenCount, 1_000);
      assert.equal(session.compacts.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { reply: { status: "unsupported" as const }, message: /cannot compact/ },
    {
      reply: new RemoteError("refused", "Another writer holds this Session."),
      message: /Another writer/,
    },
  ])("fails the turn when lume does not compact: $message", ({ reply, message }) =>
    Effect.gen(function* () {
      const host = skilledHost();
      const opened = yield* open(host);
      host.session().compactReply = reply;
      yield* startTurn(opened, 1, { text: "/compact" });
      const ended = yield* opened.takeEvent(isTerminal);
      assert.equal(ended.status, "failed");
      assert.match(ended.failure?.message ?? "", message);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps T3's context ahead of a skill command", () =>
    Effect.gen(function* () {
      const host = skilledHost();
      const opened = yield* open(host);
      const context = "Earlier work.\n\nUser message:\n";
      yield* sendTurn(host, opened, 1, {
        text: `${context}/skill:teach joins`,
        inlineContextLength: context.length,
      });
      const [text] = inputTexts(host.session().sends[0]!.input);
      assert.match(text ?? "", /^Earlier work\.\n\nUser message:\nUse skill teach\..*\n\njoins$/s);
      const runs = (message: string) =>
        opened.runtime.runsSlashCommand!({ text: message, attachments: [] });
      assert.deepEqual(["/compact", "/compact the API", "/skill:teach", "/tmp is full"].map(runs), [
        true,
        true,
        false,
        false,
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("applies a switch back after a refused skill's pick", () =>
    Effect.gen(function* () {
      const host = skilledHost();
      const opened = yield* open(host);
      const a = { instanceId: INSTANCE_ID, model: "anthropic/opus" };
      const b = { instanceId: INSTANCE_ID, model: "openai/sol" };
      const { key } = yield* sendTurn(host, opened, 1, { model: a });
      const item = host.session().start(key);
      host.session().write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);
      yield* startTurn(opened, 2, { model: b, previous: a, text: "/skill:nope" }).pipe(Effect.flip);
      yield* startTurn(opened, 3, { model: a, previous: a });
      assert.deepEqual(
        host.selects.map(({ model }) => model),
        [a.model, b.model, a.model],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const stopping = Effect.fnUntraced(function* (hold: "queued" | "running") {
    const host = skilledHost();
    const opened = yield* open(host);
    const session = host.session();
    session.compactReply = { status: "compacted", tokensBefore: 9_000, tokensAfter: 1_000 };
    session.compactHold = hold;
    yield* startTurn(opened, 1, { text: "/compact" });
    const stop = (everything: boolean) =>
      opened.takeEvent(isBound).pipe(
        Effect.flatMap(({ providerTurn }) =>
          opened.runtime.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: providerTurn.id,
            ...(everything ? { requestRuntimeRestart: true } : {}),
          }),
        ),
        Effect.forkScoped,
      );
    const ends = Effect.fnUntraced(function* (fiber: Effect.Success<ReturnType<typeof stop>>) {
      const { item } = session.compactions[0]!;
      session.write((log) =>
        log.end(item, {
          failure: { kind: "aborted", message: "Stopped.", retryable: false },
        }),
      );
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "interrupted");
      yield* Fiber.join(fiber);
    });
    return { host, session, stop, ends };
  });

  it.effect("stops a running compaction by its run", () =>
    Effect.gen(function* () {
      const { host, session, stop, ends } = yield* stopping("running");
      const fiber = yield* stop(false);
      yield* Effect.promise(() => host.until(() => session.aborted.length > 0));
      yield* ends(fiber);
      assert.deepEqual(session.aborted, ["*"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("leaves the run a queued compaction waits behind, and stops it once it starts", () =>
    Effect.gen(function* () {
      const { host, session, stop, ends } = yield* stopping("queued");
      yield* runClock;
      const fiber = yield* stop(false);
      yield* Effect.promise(() => host.until(() => session.inboxReads > 1));
      assert.deepEqual(session.aborted, []);
      session.startCompaction();
      yield* Effect.promise(() => host.until(() => session.aborted.length > 0));
      yield* ends(fiber);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a Stop for a compaction queued behind a held run", () =>
    Effect.gen(function* () {
      const { host, session, stop, ends } = yield* stopping("queued");
      session.status = "held";
      yield* runClock;
      const fiber = yield* stop(false);
      yield* Effect.promise(() => host.until(() => session.recovers.length > 0));
      session.startCompaction();
      yield* Effect.promise(() => host.until(() => session.aborted.length > 0));
      yield* ends(fiber);
      assert.deepEqual(session.recovers, ["cancel"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops everything once a queued compaction's turn comes", () =>
    Effect.gen(function* () {
      const { host, session, stop, ends } = yield* stopping("queued");
      yield* runClock;
      const fiber = yield* stop(true);
      // The run ahead is aborted, which lets lume start the compaction.
      yield* Effect.promise(() => host.until(() => session.aborted.length > 0));
      assert.deepEqual(session.stops, []);
      session.startCompaction();
      yield* Effect.promise(() => host.until(() => session.stops.length > 0));
      yield* ends(fiber);
      assert.equal(session.stops.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops everything of a Session that compacts", () =>
    Effect.gen(function* () {
      const { host, session, stop, ends } = yield* stopping("running");
      const fiber = yield* stop(true);
      yield* Effect.promise(() => host.until(() => session.stops.length > 0));
      yield* ends(fiber);
      assert.equal(session.stops.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
