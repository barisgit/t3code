import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderReplayEntry,
  ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
  type ProviderReplayTranscript,
  type ProviderReplayEntry as ProviderReplayEntryType,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProviderAdapterDriverCreateError } from "@t3tools/provider-core/server/adapterDriver";
import { LUME_PROVIDER, LumeAdapterV2Driver } from "@t3tools/provider-lume/testing";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";

export const LUME_REPLAY_PROTOCOL = "lume.protocol-ndjson";
export const LUME_REPLAY_ANY = "<any>";
/** A value the adapter generates (a Session id, an input id); replay binds it on first send. */
export const lumeReplayClientId = (ordinal: number) => `<client-id:${ordinal}>`;
const CLIENT_ID_PLACEHOLDER = /<client-id:\d+>/gu;
const CLIENT_ID_VALUE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

const LumeReplayTranscript = Schema.Struct({
  provider: Schema.Literal(LUME_PROVIDER),
  protocol: Schema.Literal(LUME_REPLAY_PROTOCOL),
  version: Schema.String,
  scenario: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});
export type LumeReplayTranscript = typeof LumeReplayTranscript.Type;
const decodeLumeReplayTranscript = Schema.decodeUnknownEffect(LumeReplayTranscript);

class LumeReplayTranscriptDecodeError extends Schema.TaggedError<LumeReplayTranscriptDecodeError>()(
  "LumeReplayTranscriptDecodeError",
  {
    scenario: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode lume replay transcript for scenario ${this.scenario ?? "<unknown>"}.`;
  }
}

class LumeReplayMismatchError extends Schema.TaggedError<LumeReplayMismatchError>()(
  "LumeReplayMismatchError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    process: Schema.Number,
    label: Schema.optional(Schema.String),
    expected: Schema.Unknown,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `lume replay frame mismatch at cursor ${this.cursor} (expected ${this.label ?? "<none>"}, received from process ${this.process}) in scenario ${this.scenario}.`;
  }
}

class LumeReplayIncompleteError extends Schema.TaggedError<LumeReplayIncompleteError>()(
  "LumeReplayIncompleteError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    remaining: Schema.Number,
    nextLabel: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `lume replay ended with ${this.remaining} unconsumed entries at cursor ${this.cursor} (next ${this.nextLabel ?? "<none>"}) in scenario ${this.scenario}.`;
  }
}

const LumeOrchestratorReplayHarnessError = Schema.Union([
  LumeReplayTranscriptDecodeError,
  ProviderAdapterDriverCreateError,
]);
type LumeOrchestratorReplayHarnessError = typeof LumeOrchestratorReplayHarnessError.Type;

function entryLabel(entry: ProviderReplayEntryType | undefined): string | undefined {
  if (entry === undefined) return undefined;
  return entry.type === "runtime_exit" ? "runtime_exit" : (entry.label ?? entry.type);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

type Bindings = ReadonlyMap<string, string>;

/** Matches one recorded string, binding placeholders the adapter has not sent yet. */
function matchString(
  expected: string,
  actual: string,
  bindings: Bindings,
  found: Map<string, string>,
): boolean {
  const placeholders = expected.match(CLIENT_ID_PLACEHOLDER);
  if (placeholders === null) return expected === actual;
  const unbound: Array<string> = [];
  const pattern = expected
    .split(CLIENT_ID_PLACEHOLDER)
    .map((literal, index) => {
      const placeholder = placeholders[index];
      if (placeholder === undefined) return escapeRegExp(literal);
      const value = bindings.get(placeholder) ?? found.get(placeholder);
      if (value !== undefined) return escapeRegExp(literal) + escapeRegExp(value);
      unbound.push(placeholder);
      return `${escapeRegExp(literal)}(${CLIENT_ID_VALUE})`;
    })
    .join("");
  const match = new RegExp(`^${pattern}$`, "u").exec(actual);
  if (match === null) return false;
  for (const [index, placeholder] of unbound.entries()) {
    const value = match[index + 1]!;
    if (found.has(placeholder) && found.get(placeholder) !== value) return false;
    found.set(placeholder, value);
  }
  return true;
}

function replayValueMatches(
  expected: unknown,
  actual: unknown,
  bindings: Bindings,
  found: Map<string, string>,
): boolean {
  if (expected === LUME_REPLAY_ANY) return true;
  if (typeof expected === "string")
    return typeof actual === "string" && matchString(expected, actual, bindings, found);
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((entry, index) => replayValueMatches(entry, actual[index], bindings, found))
    );
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return false;
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    return [...keys].every((key) =>
      replayValueMatches(expected[key], actual[key], bindings, found),
    );
  }
  return Object.is(expected, actual);
}

function bindValue(value: unknown, bindings: Bindings): unknown {
  if (typeof value === "string")
    return value.replace(
      CLIENT_ID_PLACEHOLDER,
      (placeholder) => bindings.get(placeholder) ?? placeholder,
    );
  if (Array.isArray(value)) return value.map((entry) => bindValue(entry, bindings));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, bindValue(entry, bindings)]),
  );
}

// Each connection numbers its requests; replay rebinds them per process without pinning counters.
const CLIENT_REQUEST_ID = /^c\d+$/u;

function requestId(frame: unknown): string | undefined {
  const id = isRecord(frame) ? frame.id : undefined;
  return typeof id === "string" && CLIENT_REQUEST_ID.test(id) ? id : undefined;
}

function withRequestId(expected: unknown, actual: unknown): unknown {
  const actualId = requestId(actual);
  return isRecord(expected) && requestId(expected) !== undefined && actualId !== undefined
    ? { ...expected, id: actualId }
    : expected;
}

/**
 * Every send opens a window; outbound writes reorder only inside one. Route spawns stay inside,
 * because the home route's requests race a Session route's spawn.
 */
function startsWindow(entry: ProviderReplayEntryType): boolean {
  return (
    entry.type === "expect_outbound" && isRecord(entry.frame) && entry.frame.op === "session.send"
  );
}

const RESPONSE_FRAMES = new Set(["res", "err", "open", "end"]);

/** A route's later writes may depend on this answer, so none may overtake it. */
function isPendingResponse(entry: ProviderReplayEntryType, process: number): boolean {
  return (
    entry.type === "emit_inbound" &&
    entryProcess(entry) === process &&
    isRecord(entry.frame) &&
    typeof entry.frame.t === "string" &&
    RESPONSE_FRAMES.has(entry.frame.t) &&
    requestId(entry.frame) !== undefined
  );
}

/** The route arguments after `protocol`; the configured command and its arguments vary by host. */
function lumeProcessStartFrame(command: ChildProcess.Command) {
  const args = ChildProcess.isStandardCommand(command) ? command.args : [];
  const protocol = args.indexOf("protocol");
  return { type: "process_start", args: protocol === -1 ? [...args] : args.slice(protocol) };
}

function entryProcess(entry: ProviderReplayEntryType): number {
  const label = entry.type === "runtime_exit" ? undefined : entry.label;
  const match = label === undefined ? null : /@p(\d+)$/u.exec(label);
  return match === null ? 1 : Number(match[1]);
}

const decodeJsonLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function makeLineSplitter() {
  let buffer = "";
  const decoder = new TextDecoder();
  return (chunk: Uint8Array): ReadonlyArray<string> => {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    return lines.map((line) => line.replace(/\r$/u, "")).filter((line) => line.length > 0);
  };
}

interface LumeReplayProcess {
  readonly ordinal: number;
  readonly stdout: Queue.Queue<Uint8Array, Cause.Done>;
  readonly ids: Map<string, string>;
  open: boolean;
}

/**
 * Plays one recorded multi-route exchange back at frame level. Inbound frames go out in recorded
 * order once every outbound frame recorded before them arrived; the client's concurrent requests
 * may arrive in any order inside a window, and generated ids bind on their first send.
 */
export class LumeReplayController {
  private cursor = 0;
  private failure: unknown = null;
  private readonly consumed = new Set<number>();
  private readonly held: Array<{ readonly process: LumeReplayProcess; readonly actual: unknown }> =
    [];
  private readonly processes: Array<LumeReplayProcess> = [];
  private readonly bindings = new Map<string, string>();
  private readonly transcript: LumeReplayTranscript;

  constructor(transcript: LumeReplayTranscript) {
    this.transcript = transcript;
  }

  spawn(
    command: ChildProcess.Command,
    stdout: Queue.Queue<Uint8Array, Cause.Done>,
  ): LumeReplayProcess {
    const process: LumeReplayProcess = {
      ordinal: this.processes.length + 1,
      stdout,
      ids: new Map(),
      open: true,
    };
    this.processes.push(process);
    this.receive(process, lumeProcessStartFrame(command));
    return process;
  }

  receive(process: LumeReplayProcess, actual: unknown): void {
    if (this.failure !== null) return;
    const entries = this.transcript.entries;
    let possible = false;
    for (let index = this.cursor; index < entries.length && !possible; index += 1) {
      const entry = entries[index]!;
      const pending = entry.type === "expect_outbound" && !this.consumed.has(index);
      possible =
        pending &&
        entryProcess(entry) === process.ordinal &&
        replayValueMatches(withRequestId(entry.frame, actual), actual, this.bindings, new Map());
      if (!possible && pending && startsWindow(entry)) break;
      if (isPendingResponse(entry, process.ordinal)) break;
    }
    if (!possible) {
      const expected = entries[this.cursor];
      const label = entryLabel(expected);
      this.fail(
        new LumeReplayMismatchError({
          scenario: this.transcript.scenario,
          cursor: this.cursor,
          process: process.ordinal,
          ...(label === undefined ? {} : { label }),
          expected: expected ?? null,
          actual,
        }),
      );
      return;
    }
    this.held.push({ process, actual });
    this.advance();
  }

  close(process: LumeReplayProcess): void {
    process.open = false;
    Queue.endUnsafe(process.stdout);
  }

  assertComplete(): void {
    if (this.failure !== null) throw this.failure;
    if (this.cursor !== this.transcript.entries.length || this.held.length > 0) {
      const nextLabel = entryLabel(this.transcript.entries[this.cursor]);
      throw new LumeReplayIncompleteError({
        scenario: this.transcript.scenario,
        cursor: this.cursor,
        remaining: this.transcript.entries.length - this.cursor,
        ...(nextLabel === undefined ? {} : { nextLabel }),
      });
    }
  }

  private advance(): void {
    let progressed = true;
    while (progressed && this.failure === null) {
      progressed = this.drainInbound();
      for (const [heldIndex, write] of this.held.entries()) {
        if (this.consumePending(write.process, write.actual)) {
          this.held.splice(heldIndex, 1);
          progressed = true;
          break;
        }
      }
    }
  }

  private consumePending(process: LumeReplayProcess, actual: unknown): boolean {
    const entries = this.transcript.entries;
    for (let index = this.cursor; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (entry.type !== "expect_outbound") return false;
      if (this.consumed.has(index) || entryProcess(entry) !== process.ordinal) continue;
      const found = new Map<string, string>();
      if (!replayValueMatches(withRequestId(entry.frame, actual), actual, this.bindings, found))
        continue;
      for (const [placeholder, value] of found) this.bindings.set(placeholder, value);
      const recordedId = requestId(entry.frame);
      const actualId = requestId(actual);
      if (recordedId !== undefined && actualId !== undefined) process.ids.set(recordedId, actualId);
      this.consumed.add(index);
      while (this.consumed.has(this.cursor)) this.cursor += 1;
      return true;
    }
    return false;
  }

  private drainInbound(): boolean {
    let emitted = false;
    while (this.failure === null) {
      const entry = this.transcript.entries[this.cursor];
      if (entry?.type === "runtime_exit") {
        this.cursor += 1;
        emitted = true;
        const process = this.processes.at(-1);
        if (process !== undefined) this.close(process);
        continue;
      }
      if (entry?.type !== "emit_inbound") return emitted;
      const process = this.processes[entryProcess(entry) - 1];
      if (process === undefined) return emitted;
      this.cursor += 1;
      emitted = true;
      if (!process.open) continue;
      const frame = bindValue(entry.frame, this.bindings);
      const recordedId = isRecord(frame) ? frame.id : undefined;
      const reboundId = typeof recordedId === "string" ? process.ids.get(recordedId) : undefined;
      const rebound =
        isRecord(frame) && reboundId !== undefined ? { ...frame, id: reboundId } : frame;
      Queue.offerUnsafe(process.stdout, new TextEncoder().encode(`${encodeJsonLine(rebound)}\n`));
    }
    return emitted;
  }

  private fail(cause: unknown): void {
    if (this.failure !== null) return;
    this.failure = cause;
    for (const process of this.processes) Queue.endUnsafe(process.stdout);
  }
}

/** Deliberately outside the valid pid range so the bridge's group signals never land. */
const REPLAY_PID = 999_999_999;

function makeLumeReplaySpawner(
  controller: LumeReplayController,
): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const process = controller.spawn(command, yield* Queue.unbounded<Uint8Array, Cause.Done>());
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.close(process)));
      const split = makeLineSplitter();
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(REPLAY_PID),
        exitCode: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => {
            for (const line of split(chunk)) controller.receive(process, decodeJsonLine(line));
          }),
        ),
        stdout: Stream.fromQueue(process.stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
}

export function layer<E, R>(input: {
  readonly spawner: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner, E, R>;
  readonly commandPath?: string;
  readonly commandArgs?: ReadonlyArray<string>;
  readonly environment?: ResolvedProviderInstanceEnvironment;
}) {
  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    LumeAdapterV2Driver.create({
      instanceId: ProviderInstanceId.make(LUME_PROVIDER),
      environment: input.environment ?? [],
      displayName: undefined,
      enabled: true,
      config: {
        ...LumeAdapterV2Driver.defaultConfig(),
        commandPath: input.commandPath ?? "lume",
        commandArgs: input.commandArgs ?? [],
        // Headless lume refuses an untrusted workspace; fixtures run in a disposable one.
        trustWorkspace: true,
      },
    }).pipe(Effect.map((adapter) => [adapter])),
  ).pipe(
    Layer.provide(input.spawner),
    Layer.provide(
      Layer.mergeAll(
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        NodeServices.layer,
        IdAllocator.layer,
      ),
    ),
  );
}

export const LumeOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  LumeReplayTranscript,
  LumeOrchestratorReplayHarnessError
> = {
  driver: LUME_PROVIDER,
  decodeTranscript: (transcript: ProviderReplayTranscript) =>
    decodeLumeReplayTranscript(transcript).pipe(
      Effect.mapError(
        (cause) => new LumeReplayTranscriptDecodeError({ scenario: transcript.scenario, cause }),
      ),
    ),
  makeProviderAdapterRegistryLayer: (transcript) =>
    layer({
      spawner: Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const controller = new LumeReplayController(transcript);
          yield* Effect.addFinalizer(() => Effect.sync(() => controller.assertComplete()));
          return makeLumeReplaySpawner(controller);
        }),
      ),
    }),
};

function frameLabel(frame: unknown, operations: ReadonlyMap<string, string>): string | undefined {
  if (!isRecord(frame)) return undefined;
  if (frame.type === "process_start") return "process_start";
  if (frame.t === "req" && typeof frame.op === "string") return `req:${frame.op}`;
  if (frame.t === "ev") {
    const event = isRecord(frame.envelope) ? frame.envelope.event : undefined;
    return isRecord(event) && typeof event.type === "string" ? `ev:${event.type}` : "ev";
  }
  const operation = typeof frame.id === "string" ? operations.get(frame.id) : undefined;
  return typeof frame.t === "string" ? `${frame.t}:${operation ?? "unknown"}` : undefined;
}

/** Tees every route's frames in arrival order; a later route's labels carry `@p<ordinal>`. */
export function makeLumeRecordingSpawner(
  live: ChildProcessSpawner.ChildProcessSpawner["Service"],
  entries: Array<ProviderReplayEntryType>,
): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  let spawned = 0;
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const handle = yield* live.spawn(command);
      const process = ++spawned;
      const operations = new Map<string, string>();
      const record = (type: "expect_outbound" | "emit_inbound", frame: unknown) => {
        if (isRecord(frame) && frame.t === "req" && typeof frame.id === "string")
          operations.set(frame.id, String(frame.op));
        const base = frameLabel(frame, operations);
        const label = base === undefined || process === 1 ? base : `${base}@p${process}`;
        entries.push({ type, ...(label === undefined ? {} : { label }), frame });
      };
      const recordLines = (
        type: "expect_outbound" | "emit_inbound",
        lines: ReadonlyArray<string>,
      ) => {
        for (const line of lines) record(type, decodeJsonLine(line));
      };
      record("expect_outbound", lumeProcessStartFrame(command));
      const splitIn = makeLineSplitter();
      const splitOut = makeLineSplitter();
      return ChildProcessSpawner.makeHandle({
        ...handle,
        stdin: handle.stdin.pipe(
          Sink.mapInput((chunk: Uint8Array) => {
            recordLines("expect_outbound", splitIn(chunk));
            return chunk;
          }),
        ),
        stdout: handle.stdout.pipe(
          Stream.tap((chunk) => Effect.sync(() => recordLines("emit_inbound", splitOut(chunk)))),
        ),
      });
    }),
  );
}
