import { assert, describe, it } from "@effect/vitest";
import type { Json } from "@repo/data";
import type { SessionWatch } from "@repo/session-client";
import type { AgentSession, SessionEvent } from "@repo/session-model";
import { transcript, type TranscriptView, transcriptView } from "@repo/transcript";
import { EventLog } from "@repo/transcript/testing";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  isTerminal,
  itemOf,
  layerTest,
  open,
  type Opened,
  runIdOf,
  sendTurn,
  THREAD_ID,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";
import { lumeConversation } from "./projection.ts";
import { makeLumeHasContext } from "./standingContext.ts";

const contextHost = () => {
  const host = new TestLumeHost();
  host.promptContext = true;
  return host;
};

type Sent = {
  readonly prompt: { readonly id: string; readonly content: ReadonlyArray<{ text?: string }> };
  readonly context: string;
};
const sentAt = (host: TestLumeHost, index: number) =>
  host.session().sends.at(index)!.input as unknown as Sent;
const STANDING = /^In case you're asked: you are running in T3 Code through the lume harness/;
const said = (host: TestLumeHost, index = -1) => STANDING.test(sentAt(host, index).context);

/** Sends a turn and has lume answer it; gives its run's item. */
const answered = Effect.fnUntraced(function* (
  host: TestLumeHost,
  opened: Opened,
  ordinal: number,
  options?: Parameters<typeof sendTurn>[3],
) {
  const { key } = yield* sendTurn(host, opened, ordinal, options);
  const session = host.session();
  const item = session.start(key);
  session.write((log) => {
    log.step(item, `reply-${ordinal}`, ["Done."]);
    log.end(item);
  });
  yield* opened.takeEvent(isTerminal);
  return item;
});

const steer = (
  opened: Opened,
  providerTurnId: Effect.Success<ReturnType<typeof sendTurn>>["providerTurn"]["id"],
  text: string,
) =>
  opened.runtime.steerTurn({
    threadId: THREAD_ID,
    runId: runIdOf(1),
    providerThread: opened.providerThread,
    providerTurnId,
    message: {
      messageId: MessageId.make(`message:${text}`),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
  });

const folders = (name: string) => ({
  folders: [{ name, path: "/workspace", isGitRepository: true }],
  extraRoots: [],
});

describe("T3's context beside a lume prompt", () => {
  it.effect("sends the user's words as the prompt and says T3's own text once", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      yield* answered(host, opened, 1);
      const { prompt, context } = sentAt(host, 0);
      assert.deepEqual(
        prompt.content.map(({ text }) => text),
        ["Hello lume"],
      );
      assert.match(context, STANDING);
      assert.include(context, "link_pull_request");
      assert.notMatch(context, /<\/?(runtime_info|pull_request_linking|workspace_folders)>/);

      yield* answered(host, opened, 2, {
        separated: { prompt: "And then?", context: "Earlier work." },
      });
      assert.equal(sentAt(host, 1).context, "Earlier work.");
      yield* answered(host, opened, 3);
      assert.equal(sentAt(host, 2).context, "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says it again when it changed, also back to what it was", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      const expected = [
        ["app", true],
        ["app", false],
        ["site", true],
        ["site", false],
        ["app", true],
      ] as const;
      for (const [index, [name, again]] of expected.entries()) {
        yield* answered(host, opened, index + 1, { workspace: folders(name) });
        assert.equal(said(host), again, `turn ${index + 1}`);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says it again once a compaction replaced the message that had it", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      yield* answered(host, opened, 1);
      const carrier = sentAt(host, 0);
      const second = yield* answered(host, opened, 2);
      // One that keeps the message, as lume keeps recent ones, loses nothing.
      host.session().compactContext(second, [carrier.prompt.id], [
        {
          id: carrier.prompt.id,
          role: "user",
          content: [{ type: "text", text: `<context>\n${carrier.context}\n</context>` }],
        },
      ] as unknown as Json[]);
      const third = yield* answered(host, opened, 3);
      assert.isFalse(said(host));
      host.session().compactContext(third, [carrier.prompt.id]);
      yield* answered(host, opened, 4);
      assert.isTrue(said(host));
      yield* answered(host, opened, 5);
      assert.isFalse(said(host));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says it again when the message that had it was stopped before it ran", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      const { providerTurn } = yield* sendTurn(host, opened, 1);
      yield* opened.runtime.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: providerTurn.id,
      });
      yield* opened.takeEvent(isTerminal);
      const { key } = yield* sendTurn(host, opened, 2);
      assert.isTrue(said(host));
      // A run ended before its first step gave the model nothing either.
      const session = host.session();
      const item = session.start(key);
      session.write((log) =>
        log.end(item, { failure: { kind: "aborted", message: "Stopped", retryable: false } }),
      );
      yield* opened.takeEvent(isTerminal);
      yield* answered(host, opened, 3);
      assert.isTrue(said(host));
      const { key: refused } = yield* sendTurn(host, opened, 4, { workspace: folders("app") });
      assert.isTrue(said(host));
      // Nor did a run lume refused before it asked a model.
      const run = session.start(refused);
      session.write((log) => {
        log.notice(run, "No model");
        log.end(run, {
          value: {
            text: "",
            stop: "failed",
            failure: { kind: "invalid_request", message: "No such role", retryable: false },
          },
        });
      });
      yield* opened.takeEvent(isTerminal);
      yield* answered(host, opened, 5, { workspace: folders("app") });
      assert.isTrue(said(host));
      yield* answered(host, opened, 6, { workspace: folders("app") });
      assert.isFalse(said(host));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads what a resumed Session has, and starts over in a new one", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const first = yield* open(host);
      yield* answered(host, first, 1);
      const resumed = yield* open(host, first.providerThread);
      yield* answered(host, resumed, 2);
      assert.isFalse(said(host));
      const replaced = yield* open(host);
      yield* answered(host, replaced, 3);
      assert.isTrue(said(host));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("steers without repeating it once the running message brought it", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened, 1);
      yield* steer(opened, providerTurn.id, "before the run");
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.step(item, "first", ["Looking."]));
      yield* opened.takeEvent(itemOf("assistant_message"));
      yield* steer(opened, providerTurn.id, "during it");
      // A Stop could withdraw the waiting message and leave its steer.
      assert.isTrue(said(host, 1));
      assert.equal(sentAt(host, 2).context, "");
      session.write((log) => {
        log.step(item, "reply", ["Done."]);
        log.end(item);
      });
      yield* opened.takeEvent(isTerminal);
      session.compactContext(item, [sentAt(host, 0).prompt.id]);

      const next = yield* sendTurn(host, opened, 2);
      assert.isTrue(said(host));
      const run = session.start(next.key);
      session.write((log) => log.step(run, "second", ["Looking."]));
      yield* opened.takeEvent(itemOf("assistant_message"));
      yield* steer(opened, next.providerTurn.id, "after the compaction");
      assert.isFalse(said(host));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("declines a steer when the turn ends before lume gave the history", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.step(item, "first", ["Looking."]));
      yield* opened.takeEvent(itemOf("assistant_message"));
      const asked = Promise.withResolvers<void>();
      session.historyHold = () => {
        asked.resolve();
        return new Promise(() => {});
      };
      const steering = yield* steer(opened, providerTurn.id, "too late").pipe(
        Effect.flip,
        Effect.forkChild,
      );
      yield* Effect.promise(() => asked.promise);
      session.write((log) => log.end(item));
      const error = yield* Fiber.join(steering);
      assert.equal(error._tag, "ProviderAdapterSteerDeclinedError");
      assert.lengthOf(session.sends, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends messages while a reconnected host never lists its models and roles", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.step(item, "first", ["Looking."]));
      yield* opened.takeEvent(itemOf("assistant_message"));
      host.catalogueHold = new Promise(() => {});
      yield* Effect.promise(() => host.dropConnection());
      const steering = yield* steer(opened, providerTurn.id, "after the drop").pipe(
        Effect.forkChild,
      );
      yield* Effect.promise(() => host.until(() => session.sends.length === 2));
      assert.equal(sentAt(host, 1).prompt.content[0]!.text, "after the drop");
      session.write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);
      yield* Fiber.interrupt(steering);
      yield* sendTurn(host, opened, 2);
      assert.lengthOf(session.sends, 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("declines a steer whose turn ends while the host never describes itself", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      const { key, providerTurn } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => log.step(item, "first", ["Looking."]));
      yield* opened.takeEvent(itemOf("assistant_message"));
      host.describeHold = new Promise(() => {});
      const described = host.describes;
      yield* Effect.promise(() => host.dropConnection());
      const steering = yield* steer(opened, providerTurn.id, "too late").pipe(
        Effect.flip,
        Effect.forkChild,
      );
      yield* Effect.promise(() => host.until(() => host.describes > described));
      session.write((log) => log.end(item));
      const error = yield* Fiber.join(steering);
      assert.equal(error._tag, "ProviderAdapterSteerDeclinedError");
      assert.lengthOf(session.sends, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a skill command as typed", () =>
    Effect.gen(function* () {
      const host = contextHost();
      host.skills = { user: [], session: ["teach"] };
      const opened = yield* open(host);
      yield* sendTurn(host, opened, 1, { text: "/skill:teach joins" });
      const { prompt, context } = sentAt(host, 0);
      assert.equal(prompt.content[0]!.text, "/skill:teach joins");
      assert.match(context, /\n\nUse skill teach\. Read its instructions/);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps today's messages for a host that takes no context, then moves on", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const old = { text: "Earlier.\n\nUser message:\nHi", inlineContextLength: 24 };
      const separated = { prompt: "Hi", context: "Earlier." };
      yield* answered(host, opened, 1, { ...old, separated });
      const input = host.session().sends[0]!.input as { content: Array<{ text: string }> };
      assert.equal(input.content[0]!.text, old.text);
      assert.match(input.content[1]!.text, /^<runtime_info>/);

      // An upgraded host is a new Client, which says for itself what it takes.
      host.promptContext = true;
      const upgraded = yield* open(host, opened.providerThread);
      yield* answered(host, upgraded, 2, { ...old, separated });
      assert.isTrue(said(host));
      assert.equal(sentAt(host, 1).prompt.content[0]!.text, "Hi");

      const state = transcript.initial();
      for (const event of host.session().log.events) transcript.step(state, event);
      const shown = [...lumeConversation(transcriptView()(state).turns, () => undefined)].filter(
        ({ role }) => role === "user",
      );
      assert.deepEqual(
        shown.map(({ text }) => text),
        [old.text, "Hi"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a steer sent inside lume's run without its context", () =>
    Effect.gen(function* () {
      const host = contextHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened, 1);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        const prompt = { id: "m", role: "user", content: [{ type: "text", text: "From the TUI" }] };
        const steered = log.send({ prompt, context: "Facts." } as unknown as Json, {
          key: "own",
          delivery: "steer",
        });
        log.steer(item, steered, "own");
        log.consume(steered);
      });
      const shown = yield* opened.takeEvent(itemOf("user_message"));
      assert.equal(shown.turnItem.text, "From the TUI");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  describe("in a history longer than the loaded part", () => {
    const text = "In case you're asked: you are running in T3 Code through the lume harness. Rest.";
    const prompt = (id: string, words = id) => ({
      id,
      role: "user",
      content: [{ type: "text", text: words }],
    });
    /** Asks a watch that loaded only the newest part of `log`, with older parts to page in. */
    const has = (log: EventLog, bytes = 2_000) => {
      const state = transcript.initial();
      for (const event of log.events as ReadonlyArray<SessionEvent>) transcript.step(state, event);
      const window = transcript.window!(state, bytes);
      assert.equal(window.earlier !== undefined, bytes < 20_000);
      const view = transcriptView()(transcript.load(window.saved)!);
      const watch = {
        view,
        pageGeneration: 0,
        snapshot: () => ({ view, earlier: window.earlier }),
        subscribe: () => () => undefined,
      } as unknown as SessionWatch<TranscriptView>;
      const session = {
        page: async ({ before }: { before: string }) => transcript.page!(state, before, 2_000),
        history: async ({ after, limit }: { after: number; limit: number }) =>
          log.events
            .flatMap((event) => (event.type === "entry" ? [event.entry] : []))
            .filter(({ seq }) => seq > after)
            .slice(0, limit),
      } as unknown as Pick<AgentSession, "page" | "history">;
      return Effect.promise(() => makeLumeHasContext()(session, watch, text));
    };
    const turn = (log: EventLog, key: string, context: string, words?: string) => {
      const item = log.send({ prompt: prompt(key, words), context } as unknown as Json, {
        key: `t3:runtime:v1:${key}`,
        delivery: "queue",
      });
      log.start(item);
      log.step(item, "reply", ["Done."]);
      return item;
    };
    const fill = (log: EventLog, name: string) => {
      for (let index = 0; index < 6; index += 1)
        log.end(turn(log, `${name}-${index}`, "", "x".repeat(1_000)));
    };

    it.effect("pages back to the message that had it", () =>
      Effect.gen(function* () {
        const log = new EventLog();
        log.end(turn(log, "carrier", `${text}\n\nMore.`));
        fill(log, "later");
        assert.isTrue(yield* has(log));
      }),
    );

    it.effect("does not trust an old turn still at work over the gap after it", () =>
      Effect.gen(function* () {
        const log = new EventLog();
        // Its unsettled Call keeps the first turn in every window.
        const working = turn(log, "carrier", text);
        log.tool(working, "server", "shell", { command: "serve" });
        log.release(working, "server");
        log.end(working);
        fill(log, "between");
        log.end(turn(log, "newer", text.replace("Rest", "Newer")));
        fill(log, "later");
        assert.isFalse(yield* has(log));
      }),
    );

    it.effect("sees a late result of an old turn compact the message, however much is loaded", () =>
      Effect.gen(function* () {
        const log = new EventLog();
        const old = turn(log, "old", "");
        log.tool(old, "server", "shell", { command: "serve" });
        log.release(old, "server");
        log.end(old);
        log.end(turn(log, "carrier", text));
        log.settle(old, "server", { status: "done", value: 0, text: "Served." });
        const late = log.result(`${old}/server`);
        log.startLinked(late, old, `${old}/server`);
        const at = log.events.length;
        log.compaction(late, "summary");
        log.step(late, "reply", ["It ended."]);
        log.end(late);
        fill(log, "later");
        for (const bytes of [2_000, 4_000, 6_000, 7_000, 8_000, 20_000])
          assert.isTrue(yield* has(log, bytes), `nothing dropped, ${bytes}`);
        const edit = log.events[at] as Extract<SessionEvent, { type: "entry" }>;
        log.events[at] = {
          ...edit,
          entry: { ...edit.entry, data: { name: "summary", replace: ["carrier"], with: [] } },
        };
        for (const bytes of [2_000, 4_000, 6_000, 7_000, 8_000, 20_000])
          assert.isFalse(yield* has(log, bytes), `${bytes}`);
      }),
    );
  });
});
