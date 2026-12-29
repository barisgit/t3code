import { assert, describe, it } from "@effect/vitest";
import { inputTexts } from "@repo/transcript";
import { RemoteError } from "@repo/wire";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  isTerminal,
  itemOf,
  layerTest,
  open,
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
      assert.match(String(error.cause), /no skill report/);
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
});
