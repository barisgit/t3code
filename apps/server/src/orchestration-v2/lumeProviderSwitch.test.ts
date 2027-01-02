// One thread moved between two providers, through the real orchestrator, start service and lume
// adapter over an in-memory lume host. "other" stands in for any other provider: a second instance
// with its own host and native session.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { hasUnansweredUserMessage } from "./captain.ts";
import { planProjectCommand } from "./ProjectCommands.ts";

import { LumeSettings } from "../../../../packages/provider-lume/src/settings.ts";
import { sentLumeSelection } from "../../../../packages/provider-lume/src/modelSelection.ts";
import { makeLumeAdapterV2 } from "../../../../packages/provider-lume/src/server/adapter.ts";
import { RemoteError } from "../../../../packages/lume-wire/dist/index.mjs";
import {
  TestLumeHost,
  type TestLumeSession,
  type TestSend,
} from "../../../../packages/provider-lume/src/server/lumeHost.testkit.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { threadWaits } from "../../testkit/ThreadWaits.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const LUME = ProviderInstanceId.make("lume");
const OTHER = ProviderInstanceId.make("other");
const threadId = ThreadId.make("thread:switch");
const settings = Schema.decodeSync(LumeSettings)({ enabled: true });
const select = (instanceId: ProviderInstanceId, model = "default"): ModelSelection => ({
  instanceId,
  model,
});

const harness = (name: string, hosts: { lume: TestLumeHost; other: TestLumeHost }) => {
  const adapter = (instanceId: ProviderInstanceId, host: TestLumeHost) =>
    makeLumeAdapterV2({ instanceId, settings, environment: {}, connector: host.connector });
  return ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdaptersEffect(
      Effect.all([adapter(LUME, hosts.lume), adapter(OTHER, hosts.other)]),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
      Layer.orDie,
    ),
    {
      settings: {
        captainsEnabled: true,
        providerInstances: {
          [LUME]: { driver: "lume" as never, enabled: true },
          [OTHER]: { driver: "lume" as never, enabled: true },
        },
      },
    },
  );
};

/** The first thing `read` finds of what T3 asked lume. */
const asked = <A>(host: TestLumeHost, read: () => A) => Effect.promise(() => host.until(read));

let seq = 0;
const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${++seq}`),
    threadId,
    projectId: ProjectId.make("project:switch"),
    title: "Switch",
    modelSelection: select(LUME),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const send = (text: string, modelSelection: ModelSelection) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${++seq}`),
      threadId,
      messageId: MessageId.make(`message:${seq}`),
      text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  const waits = threadWaits(orchestrator, threadId);
  /** Sends `text` and has `host` answer it; returns the prompt text the native session received. */
  const turn = Effect.fnUntraced(function* (
    host: TestLumeHost,
    ordinal: number,
    text: string,
    modelSelection: ModelSelection,
    usage?: number,
  ) {
    const all = () =>
      [...host.sessions.values()].flatMap((s) => s.sends.map((sent) => ({ s, sent })));
    const before = all().length;
    yield* send(text, modelSelection);
    const got = yield* asked(host, () => all()[before]);
    answer(got.s, got.sent, `reply-${ordinal}`, usage);
    const run = yield* waits.settled(ordinal);
    return { run, prompt: promptOf(got.sent), session: got.s };
  });
  return { orchestrator, send, turn, ...waits };
});

type SentMessage = { readonly content: ReadonlyArray<{ readonly text: string }> };
/** The first text of the message sent, which stands beside its context when lume takes that. */
const promptOf = ({ input }: TestSend) => {
  const sent = input as unknown as SentMessage | { readonly prompt: SentMessage };
  return ("prompt" in sent ? sent.prompt : sent).content[0]!.text;
};
const answer = (session: TestLumeSession, sent: TestSend, text: string, usage?: number) => {
  const item = session.start(sent.key);
  session.write((log) => {
    log.step(
      item,
      "reply",
      [text],
      usage === undefined
        ? undefined
        : ({
            stop: "end",
            meta: {
              model: "p/m",
              usage: {
                inputTokens: usage,
                outputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
              },
              timing: { startedAt: "", endedAt: "", elapsedMs: 0 },
            },
          } as never),
    );
    log.end(item);
  });
};
const count = (text: string, needle: string) => text.split(needle).length - 1;

const scenario = <A, E>(
  name: string,
  body: (
    t: Effect.Success<typeof make>,
    hosts: { lume: TestLumeHost; other: TestLumeHost },
  ) => Effect.Effect<A, E, EventSink.EventSinkV2>,
) => {
  const hosts = { lume: new TestLumeHost(), other: new TestLumeHost() };
  return make.pipe(
    Effect.flatMap((t) => body(t, hosts)),
    Effect.provide(harness(name, hosts)),
    Effect.scoped,
  );
};

describe("switching a thread between providers", () => {
  it.live("a lume captain gets its brief and steering reminders beside the user's words", () =>
    scenario("captain-context", (t, { lume }) =>
      Effect.gen(function* () {
        lume.promptContext = true;
        yield* t.orchestrator.dispatch({
          type: "thread.captain.set",
          commandId: CommandId.make(`promote:${++seq}`),
          threadId,
          captain: true,
        });
        yield* t.send("Coordinate this", select(LUME));
        const session = yield* asked(lume, () => [...lume.sessions.values()][0]);
        const first = yield* asked(lume, () => session.sends[0]);
        assert.equal(promptOf(first), "Coordinate this");
        const context = (send: TestSend) => (send.input as unknown as { context: string }).context;
        assert.include(context(first), "You are this thread's captain");
        assert.notInclude(context(first), "link_pull_request");
        const item = session.start(first.key);
        const target = yield* t.followed(1);
        yield* t.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`steer:${++seq}`),
          threadId,
          messageId: MessageId.make(`message:${seq}`),
          text: "One more thing",
          attachments: [],
          modelSelection: select(LUME),
          dispatchMode: { type: "steer_active", targetRunId: target.id },
          createdBy: "user",
          creationSource: "web",
        });
        const steer = yield* asked(lume, () => session.sends[1]);
        assert.equal(promptOf(steer), "One more thing");
        assert.include(context(steer), "message_user");
        assert.notInclude(context(steer), "link_pull_request");
        session.write((log) => {
          log.tool(item, "answer", "call_mcp", {
            tool: "t3-code/message_user",
            args: { message: "Done" },
          });
          log.settle(item, "answer", { status: "done", value: { sentMessage: "Done" } });
          log.end(item);
        });
        yield* t.settled(1);
        const { turnItems } = yield* t.projection;
        assert.isTrue(
          turnItems.some(
            (row) => row.type === "dynamic_tool" && sentMessageFromToolItem(row) === "Done",
          ),
        );
        session.compactReply = { status: "compacted", tokensBefore: 9_000, tokensAfter: 1_000 };
        yield* t.send("/compact keep the API", select(LUME));
        const compact = yield* t.settled(2);
        assert.equal(compact.status, "completed");
        const items = (yield* t.projection).turnItems.filter((row) => row.runId === compact.id);
        assert.isFalse(
          hasUnansweredUserMessage(items),
          "compaction does not ask a captain for a reply",
        );
      }),
    ),
  );

  it.live("a switch back delivers the missed turn once, to the same session", () =>
    scenario("switch-control", (t, { lume, other }) =>
      Effect.gen(function* () {
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        const away = yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        assert.equal(count(away.prompt, "LUME-ONE"), 1);
        const back = yield* t.turn(lume, 3, "LUME-THREE", select(LUME));
        assert.equal(back.session.id, first.session.id);
        assert.equal(count(back.prompt, "OTHER-TWO"), 1, "missed message once");
        assert.equal(count(back.prompt, "reply-2"), 1, "missed reply once");
        assert.equal(count(back.prompt, "LUME-ONE"), 0);
        const next = yield* t.turn(lume, 4, "LUME-FOUR", select(LUME));
        assert.equal(next.prompt, "LUME-FOUR");
      }),
    ),
  );

  it.live("sends what T3 adds beside the message to a lume that takes context", () => {
    return scenario("switch-context", (t, { lume, other }) =>
      Effect.gen(function* () {
        lume.promptContext = true;
        const sent = (session: TestLumeSession) =>
          session.sends.at(-1)!.input as unknown as {
            readonly prompt: { readonly content: ReadonlyArray<{ readonly text: string }> };
            readonly context: string;
          };
        const typed = (session: TestLumeSession) =>
          sent(session).prompt.content.map(({ text }) => text);
        const turn = Effect.fnUntraced(function* (
          host: TestLumeHost,
          ordinal: number,
          text: string,
          instance: ProviderInstanceId,
        ) {
          return (yield* t.turn(host, ordinal, text, select(instance))).session;
        });
        const session = yield* turn(lume, 1, "LUME-ONE", LUME);
        assert.deepEqual(typed(session), ["LUME-ONE"]);
        assert.match(sent(session).context, /^In case you're asked/);
        yield* turn(other, 2, "OTHER-TWO", OTHER);
        yield* turn(lume, 3, "LUME-THREE", LUME);
        assert.deepEqual(typed(session), ["LUME-THREE"]);
        const { context } = sent(session);
        assert.equal(count(context, "OTHER-TWO"), 1);
        assert.notInclude(context, "User message:");
        assert.notInclude(context, "In case you're asked", "lume still has it");
        yield* turn(lume, 4, "LUME-FOUR", LUME);
        assert.equal(sent(session).context, "");
        const shown = (yield* t.projection).turnItems.flatMap((item) =>
          item.type === "user_message" ? [item.text] : [],
        );
        assert.deepEqual(shown, ["LUME-ONE", "OTHER-TWO", "LUME-THREE", "LUME-FOUR"]);
      }),
    );
  });

  it.live("a refused send keeps the catch-up and the message for the next turn", () =>
    scenario("switch-refused", (t, { lume, other }) =>
      Effect.gen(function* () {
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        first.session.sendDrops = {
          admitted: false,
          drop: async () => {
            throw new RemoteError("refused", "Input refused by fixture");
          },
        };
        yield* t.send("LUME-THREE", select(LUME));
        assert.equal((yield* t.settled(3)).status, "failed");
        assert.equal(first.session.sends.length, 1, "lume never took the message");
        const next = yield* t.turn(lume, 4, "LUME-FOUR", select(LUME));
        assert.equal(count(next.prompt, "OTHER-TWO"), 1, "catch-up reaches lume");
        assert.equal(count(next.prompt, "LUME-THREE"), 1, "refused message reaches lume");
      }),
    ),
  );

  it.live("a message withdrawn by Stop keeps the catch-up for the next turn", () =>
    scenario("switch-withdrawn", (t, { lume, other }) =>
      Effect.gen(function* () {
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        yield* t.send("LUME-THREE", select(LUME));
        yield* asked(lume, () => first.session.sends[1]);
        // lume queued the input and has not started it, so Stop withdraws it.
        const running = yield* t.until(({ runs }) =>
          runs.find((run) => run.ordinal === 3 && run.status === "running"),
        );
        yield* t.orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`stop:${++seq}`),
          threadId,
          runId: running.id,
          createdBy: "user",
          creationSource: "web",
        } as never);
        assert.equal((yield* t.settled(3)).status, "interrupted");
        const next = yield* t.turn(lume, 4, "LUME-FOUR", select(LUME));
        assert.equal(count(next.prompt, "OTHER-TWO"), 1, "catch-up reaches lume");
      }),
    ),
  );

  it.live("a message that starts with a slash still carries the catch-up", () =>
    scenario("switch-slash", (t, { lume, other }) =>
      Effect.gen(function* () {
        yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        const back = yield* t.turn(lume, 3, "/review what we just did", select(LUME));
        assert.match(back.prompt, /\/review what we just did/);
        assert.equal(count(back.prompt, "OTHER-TWO"), 1, "lume has no slash commands");
        const next = yield* t.turn(lume, 4, "LUME-FOUR", select(LUME));
        assert.equal(next.prompt, "LUME-FOUR");
      }),
    ),
  );

  it.live("a selection lume refuses fails that message alone and says why", () =>
    scenario("switch-refused-pick", (t, { lume, other }) =>
      Effect.gen(function* () {
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        const refusal = "Sky is a primary role: start it without a parent.";
        lume.refuseSelection = () => refusal;
        const sky = { ...select(LUME), options: [{ id: "role", value: "sky" }] };
        yield* t.send("LUME-THREE", sky);
        assert.equal((yield* t.settled(3)).status, "failed");
        const errors = (yield* t.projection).turnItems.flatMap((item) =>
          item.type === "error" ? [item.failure.message] : [],
        );
        assert.include(errors.join(), refusal);
        const next = yield* t.turn(lume, 4, "LUME-FOUR", sky);
        assert.equal(next.run.status, "completed");
        assert.equal(next.session.id, first.session.id);
        assert.equal(lume.sessions.size, 1);
        assert.equal(count(next.prompt, "OTHER-TWO"), 1);
      }),
    ),
  );

  it.live("a message notes a model change only when the user changed it", () =>
    scenario("switch-note", (t, { lume }) =>
      Effect.gen(function* () {
        const resolved = { ...select(LUME, "p/head"), options: [{ id: "thinking", value: "low" }] };
        /** Sends as the web app does, and reads the change the message notes. */
        const noted = Effect.fnUntraced(function* (
          ordinal: number,
          auto: { readonly model: boolean; readonly thinking: boolean } | undefined,
        ) {
          const live = auto && {
            resolved,
            autoModel: auto.model,
            autoThinking: auto.thinking,
            preview: false,
          };
          const { thread } = yield* t.projection;
          const text = `MESSAGE-${ordinal}`;
          yield* t.turn(
            lume,
            ordinal,
            text,
            sentLumeSelection(resolved, live, thread.modelSelection),
          );
          const name = ({ model, options }: ModelSelection) =>
            [model, ...(options ?? []).map(({ value }) => value)].join(" ");
          return (yield* t.projection).turnItems.flatMap((item) =>
            item.type === "user_message" && item.text === text && item.modelSwitch
              ? [`${name(item.modelSwitch.from)} → ${name(item.modelSwitch.to)}`]
              : [],
          );
        });
        const both = { model: true, thinking: true };
        yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        assert.deepEqual(yield* noted(2, both), []);
        assert.deepEqual(yield* noted(3, undefined), []);
        assert.deepEqual(yield* noted(4, { model: true, thinking: false }), [
          "default → default low",
        ]);
        assert.deepEqual(yield* noted(5, { model: false, thinking: true }), [
          "default low → p/head",
        ]);
        assert.deepEqual(yield* noted(6, undefined), []);
        assert.deepEqual(yield* noted(7, both), ["p/head → default"]);
      }),
    ),
  );

  it.live("a model picked since the thread's last prompt reaches lume once", () =>
    scenario("switch-model", (t, { lume, other }) =>
      Effect.gen(function* () {
        const picks = () => lume.selects.map(({ model }) => model);
        yield* t.turn(lume, 1, "LUME-ONE", select(LUME, "p/first"));
        yield* t.turn(lume, 2, "LUME-TWO", select(LUME, "p/first"));
        assert.deepEqual(picks(), ["p/first"]);
        yield* t.turn(lume, 3, "LUME-THREE", select(LUME, "p/second"));
        assert.deepEqual(picks(), ["p/first", "p/second"]);
        yield* t.turn(other, 4, "OTHER-FOUR", select(OTHER));
        yield* t.turn(lume, 5, "LUME-FIVE", select(LUME, "p/second"));
        assert.deepEqual(picks(), ["p/first", "p/second"], "an old pick is not replayed");
        yield* t.turn(other, 6, "OTHER-SIX", select(OTHER));
        yield* t.turn(lume, 7, "LUME-SEVEN", select(LUME, "p/third"));
        assert.deepEqual(picks(), ["p/first", "p/second", "p/third"]);
      }),
    ),
  );

  it.live.each([
    { state: "a window T3 does not know", contextWindow: undefined, used: 132_230 },
    { state: "97% of its window in use", contextWindow: 400_000, used: 388_000 },
  ])("continues a session with $state", ({ contextWindow, used }) =>
    scenario("switch-nearly-full", (t, { lume, other }) =>
      Effect.gen(function* () {
        if (contextWindow !== undefined) {
          lume.models = [{ ref: "p/m", provider: "p", name: "M", thinking: [], contextWindow }];
        }
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME), used);
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        const back = yield* t.turn(lume, 3, "LUME-THREE", select(LUME));
        assert.equal(back.session.id, first.session.id);
        assert.equal(count(back.prompt, "OTHER-TWO"), 1);
      }),
    ),
  );

  it.live("a thread an earlier switch left in error continues its original session", () =>
    scenario("switch-stuck", (t, { lume, other }) =>
      Effect.gen(function* () {
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        const stuck = (yield* t.projection).providerThreads.find(
          (candidate) => candidate.providerInstanceId === LUME,
        )!;
        const eventSink = yield* EventSink.EventSinkV2;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:switch-stuck"),
              type: "provider-thread.updated",
              threadId,
              driver: stuck.driver,
              providerInstanceId: LUME,
              occurredAt: yield* DateTime.now,
              payload: { ...stuck, status: "error", contextUsage: { usedTokens: 132_230 } },
            },
          ],
        });
        const back = yield* t.turn(lume, 3, "LUME-THREE", select(LUME));
        assert.equal(back.run.status, "completed");
        assert.equal(back.session.id, first.session.id);
        assert.equal(count(back.prompt, "OTHER-TWO"), 1);
      }),
    ),
  );

  it.live("a delegated thread's session is a child of the one that delegated it", () =>
    scenario("switch-delegated", (t, { lume, other }) =>
      Effect.gen(function* () {
        yield* t.send("LUME-ONE", select(LUME));
        yield* asked(lume, () => lume.sessions.get("session-1")?.sends[0]);
        const run = (yield* t.projection).runs[0]!;
        const delegate = (instanceId: ProviderInstanceId, projectId?: ProjectId) =>
          t.orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate:${instanceId}:${projectId ?? "same"}`),
            ...(projectId === undefined ? {} : { projectId }),
            parentThreadId: threadId,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: "DELEGATED",
            modelSelection: select(instanceId),
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
        yield* delegate(LUME);
        yield* asked(lume, () => lume.sessions.get("session-2")?.sends[0]);
        const child = lume.opens.find((open) => open.parent !== undefined);
        assert.equal(child?.parent, "session-1");
        assert.isDefined(child?.checkout);
        yield* delegate(OTHER);
        yield* asked(other, () => other.sessions.get("session-1")?.sends[0]);
        assert.isTrue(other.opens.every((open) => open.parent === undefined));

        const projectId = ProjectId.make("project:destination");
        const commandId = CommandId.make("create-destination");
        const now = yield* DateTime.now;
        const event = Result.getOrThrow(
          planProjectCommand({
            command: {
              type: "project.create",
              commandId,
              projectId,
              title: "Destination",
              workspaceRoot: "/destination",
            },
            state: { project: undefined, workspaceOwner: undefined },
            eventId: EventId.make("destination-created"),
            now,
          }),
        );
        yield* (yield* EventSink.EventSinkV2).commitProjectCommand({
          commandId,
          projectId,
          commandType: "project.create",
          acceptedAt: now,
          event,
        });
        yield* delegate(LUME, projectId);
        yield* asked(lume, () => lume.sessions.get("session-3")?.sends[0]);
        assert.equal(lume.opens.at(-1)?.parent, "session-1");
        const childId = (yield* t.projection).subagents.at(-1)!.childThreadId!;
        const { thread } = yield* t.orchestrator.getThreadProjection(childId);
        assert.equal(thread.projectId, projectId);
        assert.isTrue(thread.lineage.ownProject);
      }),
    ),
  );

  it.live("a turn that failed after lume took it does not resend the catch-up", () =>
    scenario("switch-failed-after", (t, { lume, other }) =>
      Effect.gen(function* () {
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        yield* t.send("LUME-THREE", select(LUME));
        const sent = yield* asked(lume, () => first.session.sends[1]);
        assert.equal(count(promptOf(sent), "OTHER-TWO"), 1);
        const item = first.session.start(sent.key);
        first.session.write((log) =>
          log.end(item, { failure: { kind: "unknown", message: "model failed" } } as never),
        );
        assert.equal((yield* t.settled(3)).status, "failed");
        const next = yield* t.turn(lume, 4, "LUME-FOUR", select(LUME));
        assert.equal(next.prompt, "LUME-FOUR");
      }),
    ),
  );

  it.live("a steer during the first turn back carries only itself", () =>
    scenario("switch-steer", (t, { lume, other }) =>
      Effect.gen(function* () {
        const first = yield* t.turn(lume, 1, "LUME-ONE", select(LUME));
        yield* t.turn(other, 2, "OTHER-TWO", select(OTHER));
        yield* t.send("LUME-THREE", select(LUME));
        const sent = yield* asked(lume, () => first.session.sends[1]);
        const item = first.session.start(sent.key);
        const target = yield* t.followed(3);
        yield* t.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`steer:${++seq}`),
          threadId,
          messageId: MessageId.make(`message:steer:${seq}`),
          text: "STEER",
          attachments: [],
          modelSelection: select(LUME),
          dispatchMode: { type: "steer_active", targetRunId: target.id },
          createdBy: "user",
          creationSource: "web",
        } as never);
        const steer = yield* asked(lume, () => first.session.sends[2]);
        assert.equal(steer.delivery, "steer");
        assert.equal(promptOf(steer), "STEER");
        first.session.write((log) => {
          log.step(item, "reply", ["done"]);
          log.end(item);
        });
        yield* t.settled(3);
        const next = yield* t.turn(lume, 4, "LUME-FOUR", select(LUME));
        assert.equal(next.prompt, "LUME-FOUR");
      }),
    ),
  );

  it.live.each([
    { name: "never answers", admitted: true, late: () => {}, runs: 1, status: "cancelled" },
    {
      name: "answers after the run ended",
      admitted: true,
      late: (host: TestLumeHost) => host.dropConnection(),
      runs: 1,
      status: "completed",
    },
    {
      name: "refuses after the run ended",
      admitted: false,
      late: () => Promise.reject(new RemoteError("refused", "Refused by the fixture")),
      runs: 2,
      status: "completed",
    },
  ])("a steer lume $name reaches lume once", ({ name, admitted, late, runs, status }) =>
    scenario(`steer ${name}`, (t, { lume }) =>
      Effect.gen(function* () {
        yield* t.send("FIRST", select(LUME));
        const session = yield* asked(lume, () => [...lume.sessions.values()][0]);
        const first = yield* asked(lume, () => session.sends[0]);
        const item = session.start(first.key);
        const target = yield* t.followed(1);
        const reached = Promise.withResolvers<void>();
        const ended = Promise.withResolvers<void>();
        session.sendDrops = {
          admitted,
          drop: async () => {
            reached.resolve();
            await ended.promise;
            await late(lume);
          },
        };
        const messageId = MessageId.make(`message:steer:${++seq}`);
        yield* t.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`steer:${seq}`),
          threadId,
          messageId,
          text: "STEER",
          attachments: [],
          modelSelection: select(LUME),
          dispatchMode: { type: "steer_active", targetRunId: target.id },
          createdBy: "user",
          creationSource: "web",
        } as never);
        yield* Effect.promise(() => reached.promise);
        session.write((log) => {
          log.step(item, "reply", ["done"]);
          log.end(item);
        });
        // The reply reaches T3 with the run's end.
        yield* t.until(({ turnItems }) =>
          turnItems.find((entry) => entry.type === "assistant_message" && entry.text === "done"),
        );
        ended.resolve();
        yield* t.settled(1);
        if (runs === 2) {
          const queued = yield* asked(lume, () => session.sends[1]);
          assert.equal(promptOf(queued), "STEER");
          answer(session, queued, "reply-steer");
          yield* t.settled(2);
        }
        const next = yield* t.turn(lume, runs + 1, "NEXT", select(LUME));
        assert.equal(next.prompt, "NEXT");
        assert.deepEqual(session.sends.map(promptOf), ["FIRST", "STEER", "NEXT"]);
        const { turnItems } = yield* t.projection;
        const shown = turnItems.find(
          (entry) => entry.type === "user_message" && entry.messageId === messageId,
        );
        assert.equal(shown?.status, status);
      }),
    ),
  );
});
