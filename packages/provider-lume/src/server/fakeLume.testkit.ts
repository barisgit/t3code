import type { ObservedItem, ObservedSessionEvent } from "@repo/protocol";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const decodeFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeFrame = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const HELLO = {
  version: 5,
  minor: 11,
  capabilities: ["compaction-summary-streaming", "stream-appends", "ui.dialogs"],
  scopes: ["read", "operate", "terminal", "admin"],
};
const LAUNCHED = {
  type: "ready",
  client: {
    logging: { level: "info", maxBytes: 1, retention: { maxAgeDays: 1, maxTotalBytes: 1 } },
    release: { kind: "checkout", path: "/lume", commit: "0" },
    headlessWaitLimitMs: 3_600_000,
    recovery: "ask",
    frontend: { transcriptDensity: "standard", imagePreviews: true },
  },
};
const MODEL = "openrouter/test/model";
const MODELS = {
  current: MODEL,
  choices: [{ ref: MODEL, name: "Test", provider: "OpenRouter", contextWindow: 100_000 }],
  roles: [{ preset: "default", role: "main", description: "Default", model: MODEL, current: true }],
  thinking: { levels: ["off", "high"], current: "high" },
};
const STREAM = "stream-1";
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

export interface FakeLumeRequest {
  readonly process: number;
  readonly op: string;
  readonly input: Record<string, unknown>;
}

export interface FakeLumeOptions {
  /** Merged over an idle live state in the attach answer. */
  readonly liveState?: Record<string, unknown>;
  /** Events the Session sends while T3 reads its models, right after attaching. */
  readonly onModels?: ReadonlyArray<ObservedSessionEvent>;
  /** The Session's open items, read whenever an attach lists them. */
  readonly openItems?: ReadonlyArray<ObservedItem>;
}

/** A scripted `lume protocol` bridge: answers each route's requests and plays events on demand. */
export interface FakeLume {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly takeRequest: (op: string) => Effect.Effect<FakeLumeRequest>;
  readonly requests: (op: string) => ReadonlyArray<FakeLumeRequest>;
  readonly emit: (...events: ReadonlyArray<ObservedSessionEvent>) => Effect.Effect<void>;
  /** Stops answering, as a bridge that hangs. */
  readonly hang: Effect.Effect<void>;
  /** Ends the Session route's output, as a bridge that died. */
  readonly die: Effect.Effect<void>;
  /** Resolves once every spawned bridge saw its stdin end. */
  readonly allStdinClosed: Effect.Effect<void>;
}

interface FakeProcess {
  readonly ordinal: number;
  readonly stdout: Queue.Queue<Uint8Array, Cause.Done>;
  readonly stdinClosed: Deferred.Deferred<void>;
  observeId: string | undefined;
}

export const makeFakeLume = Effect.fnUntraced(function* (options: FakeLumeOptions = {}) {
  const processes: Array<FakeProcess> = [];
  const log: Array<FakeLumeRequest> = [];
  const pending = yield* Queue.unbounded<FakeLumeRequest>();
  const encoder = new TextEncoder();
  let hanging = false;
  let sessionId = "";
  let sequence = 1;

  const write = (process: FakeProcess, frame: unknown) =>
    Queue.offerUnsafe(process.stdout, encoder.encode(`${encodeFrame(frame)}\n`));
  // A reconnect observes on a new route; events go to the latest.
  const sessionRoute = () => processes.findLast((process) => process.observeId !== undefined);
  const send = (event: ObservedSessionEvent) => {
    const route = sessionRoute();
    if (route?.observeId === undefined) throw new Error("No lume Session is observed yet");
    sequence += 1;
    write(route, {
      t: "ev",
      id: route.observeId,
      envelope: { sessionId, streamId: STREAM, sequence, timestamp: TIMESTAMP, event },
    });
  };

  const answer = (process: FakeProcess, id: string, op: string, input: Record<string, unknown>) => {
    const reply = (result: unknown) => write(process, { t: "res", id, result });
    switch (op) {
      case "app.hello":
        return reply(HELLO);
      case "app.launch":
        return reply(LAUNCHED);
      case "app.subscribe":
        return reply({
          subscriptionId: `subscription-${process.ordinal}`,
          sessions: { items: [] },
          cursor: `["appStream-1",${process.ordinal}]`,
          sessionScope: "flat",
          state: { imagePreviews: true, nextSession: { anyModelUsable: true, model: MODEL } },
        });
      case "app.observe":
        return write(process, { t: "open", id });
      case "app.unsubscribe":
        return reply({ unsubscribed: true });
      case "app.ensureSession":
        sessionId = String(input["id"]);
        return reply({
          status: "ready",
          sessionId,
          familyRootSessionId: sessionId,
          workspace: "/workspace",
        });
      case "session.attach":
        return reply({
          attachmentId: "attachment-1",
          capabilities: [],
          renderers: [],
          session: {
            sessionId,
            createdAt: TIMESTAMP,
            updatedAt: TIMESTAMP,
            familyRootSessionId: sessionId,
            workspace: "/workspace",
            latestCommitted: { sessionId, entryId: "e1" },
            userMessageCount: 0,
            workState: { state: "idle", backgroundCallCount: 0, pendingReportCount: 0 },
          },
          liveState: {
            state: "idle",
            pendingSteerCount: 0,
            pendingFollowupCount: 0,
            pendingInputs: [],
            assistantText: [],
            assistantReasoning: [],
            toolActivity: [],
            backgroundCalls: [],
            needsYou: { own: [], tree: [] },
            openItemCount: 0,
            ...options.liveState,
          },
          ui: { surfaces: [], pendingInteractions: [] },
          cursor: `["${STREAM}",1]`,
          collections: [],
        });
      case "session.observe":
        process.observeId = id;
        return write(process, { t: "open", id });
      case "session.entries":
        return reply({
          items: [
            {
              id: "e1",
              parentId: null,
              timestamp: TIMESTAMP,
              v: 2,
              kind: "session",
              config: { model: MODEL },
              workspace: "/workspace",
            },
          ],
          total: 1,
        });
      case "items.list": {
        const items = (options.openItems ?? []).map((item) => ({ ...item, sessionId }));
        return reply({ items, total: items.length });
      }
      case "session.models":
        for (const event of options.onModels ?? []) send(event);
        return reply(MODELS);
      case "session.send":
        return reply({ accepted: true });
      case "session.abort":
        return reply({ aborted: true });
      case "session.detach":
        return reply({});
    }
  };

  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const process: FakeProcess = {
        ordinal: processes.length + 1,
        stdout: yield* Queue.unbounded<Uint8Array, Cause.Done>(),
        stdinClosed: yield* Deferred.make<void>(),
        observeId: undefined,
      };
      processes.push(process);
      let buffer = "";
      const decoder = new TextDecoder();
      const receive = (chunk: Uint8Array) =>
        Effect.sync(() => {
          buffer += decoder.decode(chunk, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line.trim() === "") continue;
            const frame = decodeFrame(line);
            if (frame["t"] !== "req") continue;
            const request = {
              process: process.ordinal,
              op: String(frame["op"]),
              input: (frame["input"] ?? {}) as Record<string, unknown>,
            };
            log.push(request);
            Queue.offerUnsafe(pending, request);
            if (!hanging) answer(process, String(frame["id"]), request.op, request.input);
          }
        });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(999_999_998),
        exitCode: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach(receive).pipe(
          Sink.ensuring(Deferred.succeed(process.stdinClosed, undefined)),
        ),
        stdout: Stream.fromQueue(process.stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  return {
    spawner,
    takeRequest: (op: string) =>
      Effect.gen(function* () {
        while (true) {
          const request = yield* Queue.take(pending);
          if (request.op === op) return request;
        }
      }),
    requests: (op: string) => log.filter((request) => request.op === op),
    emit: (...events: ReadonlyArray<ObservedSessionEvent>) =>
      Effect.sync(() => {
        for (const event of events) send(event);
      }),
    hang: Effect.sync(() => {
      hanging = true;
    }),
    die: Effect.sync(() => {
      const route = sessionRoute();
      if (route !== undefined) Queue.endUnsafe(route.stdout);
    }),
    allStdinClosed: Effect.suspend(() =>
      Effect.forEach(processes, (process) => Deferred.await(process.stdinClosed), {
        discard: true,
      }),
    ),
  } satisfies FakeLume;
});
