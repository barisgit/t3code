import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { LumeSettings } from "../settings.ts";
import { makeLumeAdapterV2 } from "./adapter.ts";
import {
  type LumeConnection,
  type LumeConnector,
  type LumeListed,
  makeLumeConnection,
} from "./connection.ts";
import type { TestLumeHost } from "./lumeHost.testkit.ts";

// The adapter over a `TestLumeHost`, as the provider's tests drive it.

export const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

export const INSTANCE_ID = ProviderInstanceId.make("lume");
export const THREAD_ID = ThreadId.make("thread-lume-test");
const settings = Schema.decodeSync(LumeSettings)({ enabled: true });
export const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const modelSelection: ModelSelection = { instanceId: INSTANCE_ID, model: "default" };

export type Event = ProviderAdapter.ProviderAdapterEvent;
export type TurnItemEvent = Extract<Event, { type: "turn_item.updated" }>;

export const isTerminal = (event: Event): event is Extract<Event, { type: "turn.terminal" }> =>
  event.type === "turn.terminal";
export const isBound = (event: Event): event is Extract<Event, { type: "provider_turn.updated" }> =>
  event.type === "provider_turn.updated" && event.providerTurn.nativeTurnRef !== null;
export const itemOf =
  <T extends TurnItemEvent["turnItem"]["type"]>(type: T, status?: string) =>
  (
    event: Event,
  ): event is TurnItemEvent & { turnItem: Extract<TurnItemEvent["turnItem"], { type: T }> } =>
    event.type === "turn_item.updated" &&
    event.turnItem.type === type &&
    (status === undefined || event.turnItem.status === status);

/** An image attachment of `sizeBytes`, saved where T3 keeps attachments. */
export const savedImage = Effect.fnUntraced(function* (id: string, sizeBytes: number) {
  const provider = yield* ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const attachment = {
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes,
  } as const;
  yield* fs.writeFile(provider.resolveAttachmentPath(attachment)!, Buffer.alloc(sizeBytes));
  return attachment;
});

/** Lets a test's clock run on by itself, for what the provider asks lume again after a wait. */
export const runClock = TestClock.adjust("1 second").pipe(Effect.forever, Effect.forkScoped);

/** An enabled instance's connection, opened through `connector`. */
export const connectionTo = (connector: LumeConnector) =>
  makeLumeConnection({ settings, environment: {}, connector });

/** What lume listed, once `ready` accepts it. */
export const listedOnce = ({ listed }: LumeConnection, ready: (listed: LumeListed) => boolean) =>
  SubscriptionRef.changes(listed).pipe(
    Stream.filter(ready),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

export const open = Effect.fnUntraced(function* (
  host: TestLumeHost,
  existingProviderThread?: OrchestrationV2ProviderThread,
  /** Resumes the thread as a T3 started again does, with what it stored of these turns. */
  storedTurns?: ProviderAdapter.ProviderAdapterStoredTurns,
) {
  const continuations =
    yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
  const connection = yield* connectionTo(host.connector);
  const adapter = yield* makeLumeAdapterV2({
    instanceId: INSTANCE_ID,
    settings,
    environment: {},
    connection,
    continuationRequests: {
      offer: (request) => Queue.offer(continuations, request).pipe(Effect.asVoid),
    },
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: ProviderSessionId.make(`provider-session-${host.opens.length + 1}`),
    modelSelection,
    runtimePolicy,
  });
  const emitted = yield* Queue.unbounded<Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = <A extends Event>(predicate: (event: Event) => event is A) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });
  /** Every event up to and including the first `predicate` accepts. */
  const takeUntil = (predicate: (event: Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<Event> = [];
      while (true) {
        const event = yield* Queue.take(emitted);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    });
  const loads = { threadId: THREAD_ID, modelSelection, runtimePolicy };
  const providerThread = yield* existingProviderThread !== undefined && storedTurns !== undefined
    ? runtime.resumeThread({
        ...loads,
        providerThread: existingProviderThread,
        storedTurns: Effect.succeed(storedTurns),
        restartContinuationRunId: runIdOf(2),
      })
    : runtime.ensureThread({
        ...loads,
        ...(existingProviderThread === undefined ? {} : { existingProviderThread }),
      });
  return { adapter, runtime, takeEvent, takeUntil, providerThread, continuations, connection };
});

export type Opened = Effect.Success<ReturnType<typeof open>>;

export const runIdOf = (ordinal: number) => RunId.make(`run:lume:${ordinal}`);
export const attemptIdOf = (ordinal: number) =>
  RunAttemptId.make(`run-attempt:${runIdOf(ordinal)}:1`);

export const appThread = Effect.fnUntraced(function* () {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: "project:lume" as OrchestrationV2AppThread["projectId"],
    title: "lume test thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  } satisfies OrchestrationV2AppThread;
});

type TurnOptions = {
  readonly model?: ModelSelection;
  readonly previous?: ModelSelection;
  readonly wake?: MessageId;
  /** The run a restart cut off, which this turn continues. */
  readonly restarts?: RunId;
  readonly offer?: ProviderAdapter.ProviderAdapterTurnInput["onPromptOffer"];
  readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
  readonly workspace?: ProviderAdapter.ProviderAdapterRuntimePolicy["workspace"];
  readonly text?: string;
  readonly inlineContextLength?: number;
  readonly separated?: ProviderAdapter.ProviderAdapterTurnMessage["separated"];
};

/** Starts a T3 turn, for an input lume may never show; `sendTurn` also waits for its run. */
export const startTurn = Effect.fnUntraced(function* (
  opened: Pick<Opened, "runtime" | "providerThread">,
  ordinal = 1,
  options: TurnOptions = {},
) {
  const runId = runIdOf(ordinal);
  yield* opened.runtime.startTurn({
    appThread: yield* appThread(),
    threadId: THREAD_ID,
    runId,
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: attemptIdOf(ordinal),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread: opened.providerThread,
    message:
      options.wake === undefined
        ? {
            messageId: MessageId.make(`message:lume:${ordinal}`),
            text: options.text ?? "Hello lume",
            separated: options.separated,
            attachments: options.attachments ?? [],
            createdBy: "user",
            creationSource: "web",
          }
        : {
            messageId: options.wake,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "provider",
          },
    modelSelection: options.model ?? modelSelection,
    ...(options.inlineContextLength === undefined
      ? {}
      : { inlineContextLength: options.inlineContextLength }),
    ...(options.previous === undefined ? {} : { previousSelection: options.previous }),
    ...(options.restarts === undefined ? {} : { restartContinuationOfRunId: options.restarts }),
    ...(options.offer === undefined ? {} : { onPromptOffer: options.offer }),
    runtimePolicy: { ...runtimePolicy, workspace: options.workspace },
  });
});

/** Starts a T3 turn and waits until lume admitted its input; returns the key it was sent under. */
export const sendTurn = Effect.fnUntraced(function* (
  host: TestLumeHost,
  opened: Opened,
  ordinal = 1,
  options: TurnOptions = {},
) {
  yield* startTurn(opened, ordinal, options);
  const bound = yield* opened.takeEvent(isBound);
  const sent = host.session().sends.at(-1);
  return { key: sent?.key ?? "", providerTurn: bound.providerTurn };
});
