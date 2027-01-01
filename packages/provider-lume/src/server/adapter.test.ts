import { assert, describe, expect, it } from "@effect/vitest";
import { recordedAt } from "@repo/transcript/testing";
import { MEDIA_READ_MAX_BYTES, SESSION_WIRE_MAX_FRAME_BYTES } from "@repo/session-model";
import { jsonBytes, RemoteError } from "@repo/wire";
import { MessageId, ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderAdapterTurnStartError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { LumeSettings } from "../settings.ts";
import { makeLumeAdapterV2 } from "./adapter.ts";
import {
  INSTANCE_ID,
  isTerminal,
  itemOf,
  layerTest,
  open,
  runIdOf,
  savedImage,
  runtimePolicy,
  sendTurn,
  startTurn,
  THREAD_ID,
  type TurnItemEvent,
} from "./adapterHarness.testkit.ts";
import { inputTexts } from "@repo/transcript";
import { TestLumeHost } from "./lumeHost.testkit.ts";

const settings = Schema.decodeSync(LumeSettings)({ enabled: true });

describe("LumeAdapterV2", () => {
  it.effect("counts instructions and escaped user text against the image frame budget", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const image = yield* savedImage("edge", MEDIA_READ_MAX_BYTES);
      yield* sendTurn(host, opened, 1, { text: '"'.repeat(600), attachments: [image] });
      const [text, instructions] = inputTexts(host.session().sends[0]!.input);
      assert.include(text, (yield* ProviderHost).resolveAttachmentPath(image)!);
      assert.include(instructions, "<runtime_info>");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps oversized images as paths without requeuing a combined steer", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const provider = yield* ProviderHost;
      const large = yield* savedImage("large", 7_000_000);
      const { key, providerTurn } = yield* sendTurn(host, opened, 1, { attachments: [large] });
      const session = host.session();
      session.start(key);
      const steerImages = (id: string, attachments: (typeof large)[]) =>
        opened.runtime.steerTurn({
          threadId: THREAD_ID,
          runId: runIdOf(1),
          providerThread: opened.providerThread,
          providerTurnId: providerTurn.id,
          message: {
            messageId: MessageId.make(id),
            text: "Review these too",
            attachments,
            createdBy: "user",
            creationSource: "web",
          },
        });
      const images = yield* Effect.forEach(["a", "b", "c"], (id) => savedImage(id, 2_200_000));
      yield* steerImages("message:large-steer", images);
      const [ordinary, steer] = session.sends;
      assert.isBelow(jsonBytes(ordinary!.input), SESSION_WIRE_MAX_FRAME_BYTES);
      assert.include(inputTexts(ordinary!.input)[0], provider.resolveAttachmentPath(large)!);
      assert.equal(steer!.delivery, "steer");
      assert.isBelow(jsonBytes(steer!.input), SESSION_WIRE_MAX_FRAME_BYTES);
      expect(steer!.input).toMatchObject({
        content: [{ type: "text" }, { type: "image" }, { type: "image" }],
      });
      assert.include(inputTexts(steer!.input)[0], provider.resolveAttachmentPath(images[2]!)!);

      const first = yield* savedImage("first", 1_000_000);
      const middle = yield* savedImage("middle", 6_000_000);
      const last = yield* savedImage("last", 1_000_000);
      yield* steerImages("message:ordered-steer", [first, middle, last]);
      const ordered = session.sends[2]!.input;
      const [text] = inputTexts(ordered);
      assert.include(text, provider.resolveAttachmentPath(middle)!);
      assert.include(text, provider.resolveAttachmentPath(last)!);
      expect(ordered).toMatchObject({ content: [{ type: "text" }, { type: "image" }] });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("lists the turn's workspace folders without changing the checkout", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      yield* sendTurn(host, opened, 1, {
        workspace: {
          folders: [
            { name: "app", path: "/workspace", isGitRepository: true },
            { name: "notes", path: "/notes", isGitRepository: false },
          ],
          extraRoots: ["/notes"],
        },
      });
      const [, instructions] = inputTexts(host.session().sends[0]!.input);
      assert.include(instructions, "Your working directory: /workspace");
      assert.include(instructions, "app (Git repository): /workspace");
      assert.include(instructions, "notes (folder): /notes");
      assert.deepEqual(host.opens, [{ checkout: { folder: "/workspace" } }]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends images as parts and files as paths, including when steering", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const image = {
        type: "image",
        id: "shot",
        name: "shot.png",
        mimeType: "image/jpeg",
        sizeBytes: 68,
      } as const;
      const file = {
        type: "file",
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      } as const;
      const provider = yield* ProviderHost;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(provider.resolveAttachmentPath(image)!, Buffer.from(png, "base64"));
      const { key, providerTurn } = yield* sendTurn(host, opened, 1, {
        text: "Review",
        attachments: [image, file],
      });
      const session = host.session();
      session.start(key);
      yield* opened.runtime.steerTurn({
        threadId: THREAD_ID,
        runId: runIdOf(1),
        providerThread: opened.providerThread,
        providerTurnId: providerTurn.id,
        message: {
          messageId: MessageId.make("message:steer"),
          text: "Look again",
          attachments: [image],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const part = {
        type: "image",
        url: `data:image/png;base64,${png}`,
        mediaType: "image/png",
      };
      expect(session.sends[0]!.input).toMatchObject({
        content: [
          {
            type: "text",
            text: `Review\n\n[Attached file "notes.txt" is saved at: ${provider.resolveAttachmentPath(file)}]`,
          },
          part,
          { type: "text", text: expect.stringContaining("<runtime_info>") },
        ],
      });
      assert.deepInclude(session.sends[1]!.input, {
        content: [{ type: "text", text: "Look again" }, part],
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "opens a new Session in the project's checkout and reopens the one a thread names",
    () =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const first = yield* open(host);
        assert.deepEqual(host.opens, [{ checkout: { folder: "/workspace" } }]);
        assert.equal(first.providerThread.nativeThreadRef?.nativeId, "session-1");

        const resumed = yield* open(host, first.providerThread);
        assert.deepEqual(host.opens.at(-1), { id: "session-1" });
        assert.equal(resumed.providerThread.id, first.providerThread.id);
        assert.equal(host.sessions.size, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("replaces the Session on a forced new thread, as a child of the one it continues", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const pick = { instanceId: INSTANCE_ID, model: "openai/plain" };
      const { key } = yield* sendTurn(host, opened, 1, { model: pick });
      const old = host.session();
      const first = old.start(key);
      old.write((log) => {
        log.tool(first, "t1", "build");
        log.release(first, "t1");
        log.end(first);
      });
      yield* opened.takeEvent(isTerminal);
      assert.isTrue(yield* opened.runtime.hasPendingBackgroundWork!);

      const providerThread = yield* opened.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: pick,
        runtimePolicy,
        existingProviderThread: opened.providerThread,
        forceNewNativeThread: true,
        parentNativeThreadId: "session-1",
      });
      assert.deepEqual(host.opens.at(-1), {
        checkout: { folder: "/workspace" },
        parent: "session-1",
      });
      assert.equal(providerThread.id, opened.providerThread.id);
      assert.equal(providerThread.nativeThreadRef?.nativeId, "session-2");
      assert.equal(old.handles, 0, "the replaced Session is given back");
      yield* opened.takeEvent(itemOf("dynamic_tool", "interrupted"));
      assert.isFalse(yield* opened.runtime.hasPendingBackgroundWork!);

      const next = { ...opened, providerThread };
      const sent = yield* sendTurn(host, next, 2, { model: pick, previous: pick });
      assert.deepEqual(host.selects.at(-1), { session: "session-2", model: "openai/plain" });
      const session = host.session("session-2");
      const item = session.start(sent.key);
      session.write((log) => {
        log.step(item, "reply", ["From the new one"]);
        log.end(item);
      });
      const reply = yield* opened.takeEvent(itemOf("assistant_message", "completed"));
      assert.equal(reply.turnItem.text, "From the new one");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("starts without a parent lume refuses, and opens nothing twice", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const replace = opened.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: { instanceId: INSTANCE_ID, model: "default" },
        runtimePolicy,
        existingProviderThread: opened.providerThread,
        forceNewNativeThread: true,
        parentNativeThreadId: "session-1",
      });
      host.refuseOpen = ({ parent }) =>
        parent === undefined ? undefined : new RemoteError("invalid", "Too deep.");
      assert.equal((yield* replace).nativeThreadRef?.nativeId, "session-2");
      assert.deepEqual(host.opens.at(-1), { checkout: { folder: "/workspace" } });

      const opens = host.opens.length;
      host.refuseOpen = () => new RemoteError("unavailable", "The host is starting.");
      const failure = yield* replace.pipe(Effect.flip);
      assert.match(String(failure.cause), /The host is starting/);
      assert.equal(host.opens.length, opens + 1);
      assert.equal(host.sessions.size, 2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["reported", "missing", "resumed"] as const)(
    "counts main-agent spend without compaction when a step is %s",
    (scenario) =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const opened = yield* open(host);
        const { key } = yield* sendTurn(host, opened);
        const session = host.session();
        const item = session.start(key);
        session.write((log) => {
          const step = (input: number | null) => ({
            stop: "end",
            meta: {
              model: "p/m",
              usage: { inputTokens: input ?? 0, outputTokens: 2, reported: { input, output: 2 } },
            },
          });
          log.stepIntent(item, "model/0/0");
          if (scenario === "resumed") {
            log.mark("run.held", item);
            log.mark("run.resume", item);
          }
          log.stepDone(item, "model/0/0", "First", 0, step(scenario === "missing" ? null : 10));
          log.step(item, "model/extension/compaction/0", [], step(500));
          log.step(item, "model/1/0", ["Last"], step(20));
          log.end(item);
        });
        const events = yield* opened.takeUntil(isTerminal);
        const usage = events
          .flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.turnTokenUsage
              ? [event.providerTurn.turnTokenUsage]
              : [],
          )
          .at(-1);
        assert.equal(usage?.usageStatus, scenario === "reported" ? "complete" : "partial");
        assert.equal(usage?.inputTokens, scenario === "missing" ? 20 : 30);
        assert.equal(usage?.outputTokens, 4);
        assert.deepEqual(usage?.models, ["p/m"]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reports the window of the model the Session runs, not the one T3 selected", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.models = [
        { ref: "p/m", provider: "p", name: "M", thinking: ["high"], contextWindow: 400_000 },
      ];
      const first = yield* open(host);
      host.session().running = { model: "p/m", thinking: "high" };
      const opened = yield* open(host, first.providerThread);
      const automatic = { instanceId: INSTANCE_ID, model: "default" };
      assert.equal(opened.runtime.getModelContextWindow?.(automatic, "/workspace"), 400_000);

      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) => {
        log.step(item, "reply", ["Hi"], {
          stop: "end",
          meta: {
            model: "p/m",
            usage: {
              inputTokens: 390_000,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
            },
            timing: { startedAt: "", endedAt: "", elapsedMs: 0 },
          },
        } as never);
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);
      const usage = events.flatMap((event) =>
        event.type === "provider_thread.updated" && event.providerThread.contextUsage
          ? [event.providerThread.contextUsage]
          : [],
      );
      assert.equal(usage.at(-1)?.maxTokens, 400_000);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.each(["send", "close"] as const)(
    "gives back the handle a reattach opens when a %s races it",
    (race) =>
      Effect.gen(function* () {
        const host = new TestLumeHost();
        const adapter = yield* makeLumeAdapterV2({
          instanceId: INSTANCE_ID,
          settings,
          environment: {},
          connector: host.connector,
        });
        const modelSelection = { instanceId: INSTANCE_ID, model: "default" };
        const hold = Promise.withResolvers<void>();
        yield* Effect.gen(function* () {
          const runtime = yield* adapter.openSession({
            threadId: THREAD_ID,
            providerSessionId: ProviderSessionId.make("provider-session-1"),
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* runtime.ensureThread({
            threadId: THREAD_ID,
            modelSelection,
            runtimePolicy,
          });
          host.openHold = hold.promise;
          yield* Effect.promise(() => host.dropConnection());
          yield* Effect.promise(() => host.until(() => host.opens[1]));
          if (race === "close") return;
          // Runs up to its wait for the handle the held open brings.
          yield* startTurn({ runtime, providerThread }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          hold.resolve();
          yield* Effect.promise(() => host.until(() => host.session().sends[0]));
        }).pipe(Effect.scoped);
        hold.resolve();
        const session = host.session();
        yield* Effect.promise(() =>
          host.until(() => session.opened === 2 && session.handles === 0),
        );
        assert.equal(host.opens.length, 2, "one open serves the reattach and the send");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a prompt's live thinking, text and tool call, then ends the turn", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      assert.equal(inputTexts(session.sends[0]!.input)[0], "Hello lume");

      const item = session.start(key);
      session.write((log) => {
        log.stepIntent(item, "c1");
        log.reasoning(item, "c1", 0, "Weighing it", { startedAt: recordedAt(3) });
      });
      const thinking = yield* opened.takeEvent(itemOf("reasoning", "running"));
      assert.equal(thinking.turnItem.text, "Weighing it");

      session.write((log) => {
        log.batch(item, "c1", 0, "Hi");
        log.stepDone(item, "c1", "Hi there", 0, { reasoning: "Weighing it" });
        log.tool(item, "t1", "bash", { command: "ls" });
        log.settle(item, "t1", { status: "done", value: { exitCode: 0 }, text: "file.txt" });
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);

      const items = events.filter(
        (event): event is TurnItemEvent => event.type === "turn_item.updated",
      );
      const last = (type: TurnItemEvent["turnItem"]["type"]) =>
        items.findLast((event) => event.turnItem.type === type)?.turnItem;
      const reasoning = last("reasoning");
      assert.equal(reasoning?.id, thinking.turnItem.id, "recorded thinking keeps its live item");
      assert.equal(reasoning?.status, "completed");
      const reply = last("assistant_message");
      assert.equal(reply?.type === "assistant_message" && reply.text, "Hi there");
      assert.equal(reply?.status, "completed");
      const tool = last("command_execution");
      assert.deepInclude(tool, { status: "completed", input: "ls", output: "file.txt" });
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails the turn with the failure lume recorded", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      session.write((log) =>
        log.end(item, {
          failure: { kind: "provider", message: "The model is down.", retryable: false },
        }),
      );
      const terminal = yield* opened.takeEvent(isTerminal);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.failure?.message, "The model is down.");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends no input when its offer cannot be recorded", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const refused = yield* startTurn(opened, 1, {
        offer: Effect.fail(
          new ProviderAdapterTurnStartError({
            driver: ProviderDriverKind.make("lume"),
            threadId: THREAD_ID,
            providerThreadId: opened.providerThread.id,
            runId: runIdOf(1),
            refusedBeforePrompt: true,
          }),
        ),
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refused));
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "failed");
      assert.deepEqual(host.session().sends, []);

      let sentBeforeOffer = -1;
      yield* sendTurn(host, opened, 2, {
        offer: Effect.sync(() => {
          sentBeforeOffer = host.session().sends.length;
        }),
      });
      assert.equal(sentBeforeOffer, 0);
      assert.equal(host.session().sends.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("withdraws an input lume has not run, and aborts one it runs", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const queued = yield* sendTurn(host, opened, 1);
      yield* opened.runtime.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: queued.providerTurn.id,
      });
      assert.equal((yield* opened.takeEvent(isTerminal)).status, "interrupted");
      assert.deepEqual(host.session().aborted, []);

      const running = yield* sendTurn(host, opened, 2);
      const session = host.session();
      const item = session.start(running.key);
      const interrupting = yield* opened.runtime
        .interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      const terminal = yield* opened.takeEvent(isTerminal).pipe(Effect.forkScoped);
      assert.equal(yield* Effect.promise(() => session.firstAbort), running.key);
      session.write((log) =>
        log.end(item, { failure: { kind: "aborted", message: "Stopped.", retryable: false } }),
      );
      assert.equal((yield* Fiber.join(terminal)).status, "interrupted");
      yield* Fiber.join(interrupting);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("carries a turn on across a lost connection", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const opened = yield* open(host);
      const { key } = yield* sendTurn(host, opened);
      const session = host.session();
      const item = session.start(key);
      yield* Effect.promise(() => host.dropConnection());
      session.write((log) => {
        log.step(item, "c1", ["After the gap"]);
        log.end(item);
      });
      const events = yield* opened.takeUntil(isTerminal);
      const reply = events.findLast(itemOf("assistant_message"));
      assert.equal(reply?.turnItem.text, "After the gap");
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
