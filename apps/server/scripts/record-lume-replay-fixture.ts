/**
 * Records a lume replay transcript through the real orchestrator and LumeAdapterV2, replaying and
 * asserting it before writing, against a disposable root whose credential vault holds
 * OPENROUTER_API_KEY from `--env-file` (default `~/.env`). See docs/operations/lume-client.md.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { pipe } from "effect/Function";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderReplayEntry, ProviderReplayTranscript } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as LumeAdapterV2Testkit from "../src/orchestration-v2/Adapters/LumeAdapterV2.testkit.ts";
import {
  LUME_REPLAY_ANY,
  LUME_REPLAY_PROTOCOL,
  LumeOrchestratorReplayHarness,
  lumeReplayClientId,
  makeLumeRecordingSpawner,
} from "../src/orchestration-v2/Adapters/LumeAdapterV2.testkit.ts";
import { LUME_PROVIDER } from "@t3tools/provider-lume/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { provideDeterministicTestRuntime } from "../src/orchestration-v2/testkit/DeterministicRuntime.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "../src/orchestration-v2/testkit/fixtures/index.ts";
import { materializeFixtureInput } from "../src/orchestration-v2/testkit/fixtures/shared.ts";
import { runOrchestratorV2ProviderReplayScenario } from "../src/orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  checkpointWorkspace,
  makeCheckpointWorkspace,
} from "@t3tools/provider-testing/replayWorkspace";
import { lumeRootEnvironment, provisionLumeRecorderRoot } from "./lumeRecorderRoot.ts";
import { scrubLumeRuntimeInstructions } from "./lumeReplayRecordingScrub.ts";

// lume's trial model: cheap, and fast enough for tiny prompts.
const DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1017";
const CLOCK_TICK = Duration.millis(20);

function readArgValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const scenario = readArgValue("--scenario");
const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find((entry) => entry.name === scenario);
const variant = fixture?.providers.find((provider) => provider.driver === LUME_PROVIDER);
if (fixture === undefined || variant === undefined) {
  const names = ORCHESTRATOR_REPLAY_FIXTURES.filter((entry) =>
    entry.providers.some((provider) => provider.driver === LUME_PROVIDER),
  ).map((entry) => entry.name);
  throw new Error(`Pass --scenario with a fixture that registers lume: ${names.join(", ")}`);
}

const command = process.env.T3_LUME_COMMAND ?? "lume";
const commandArgs: ReadonlyArray<string> = Schema.decodeSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
)(process.env.T3_LUME_ARGS ?? "[]");
const checkout = process.env.T3_LUME_CHECKOUT;
const model = process.env.T3_LUME_MODEL ?? DEFAULT_MODEL;
const home = process.env.HOME ?? "";
const API_KEY_NAME = "OPENROUTER_API_KEY";

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const ISO_TIMESTAMP_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gu;
const NORMALIZED_EPOCH_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"));
// Epoch milliseconds lume stamps on envelopes and entries; smaller numbers are not times.
const EPOCH_MS_FLOOR = 1_000_000_000_000;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((entry) => mapStrings(entry, map));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, mapStrings(entry, map)]),
  );
}

/** UUIDs the adapter sent before lume ever did: its Session ids and generated input ids. */
function clientGeneratedIds(
  entries: ReadonlyArray<ProviderReplayEntry>,
): ReadonlyMap<string, string> {
  const seen = new Set<string>();
  const generated = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type === "runtime_exit") continue;
    mapStrings(entry.frame, (text) => {
      for (const match of text.matchAll(UUID_PATTERN)) {
        const uuid = match[0].toLowerCase();
        if (seen.has(uuid)) continue;
        seen.add(uuid);
        if (entry.type === "expect_outbound")
          generated.set(uuid, lumeReplayClientId(generated.size + 1));
      }
      return text;
    });
  }
  return generated;
}

// Normalize both directions consistently so echoed ids, paths and times still match on replay.
function normalizeEntries(input: {
  readonly entries: ReadonlyArray<ProviderReplayEntry>;
  readonly root: string;
  readonly workspace: string;
}): ReadonlyArray<ProviderReplayEntry> {
  const loosened = input.entries.map((entry) =>
    entry.type === "expect_outbound" ? { ...entry, frame: looseOutbound(entry.frame) } : entry,
  );
  const generated = clientGeneratedIds(loosened);
  const uuids = new Map<string, string>();
  let timeAnchorMs: number | undefined;
  const shiftTime = (ms: number): number => {
    timeAnchorMs ??= ms;
    return NORMALIZED_EPOCH_MS + (ms - timeAnchorMs);
  };
  const paths: ReadonlyArray<readonly [string, string]> = [
    [input.root, "<lume-root>"],
    [input.workspace, "<workspace>"],
    ...(checkout === undefined ? [] : [[checkout, "<lume-checkout>"] as const]),
    ...(home.length > 1 ? [[home, "~"] as const] : []),
  ];
  const normalizeString = (value: string): string => {
    let next = scrubLumeRuntimeInstructions(value);
    for (const [path, placeholder] of paths) {
      next = next.replace(new RegExp(escapeRegExp(path), "gu"), placeholder);
    }
    return next
      .replace(ISO_TIMESTAMP_PATTERN, (iso) =>
        pipe(
          DateTime.makeUnsafe(iso),
          DateTime.toEpochMillis,
          shiftTime,
          DateTime.makeUnsafe,
          DateTime.formatIso,
        ),
      )
      .replace(UUID_PATTERN, (match) => {
        const uuid = match.toLowerCase();
        const placeholder = generated.get(uuid);
        if (placeholder !== undefined) return placeholder;
        const existing = uuids.get(uuid);
        if (existing !== undefined) return existing;
        const next = `00000000-0000-4000-8000-${String(uuids.size + 1).padStart(12, "0")}`;
        uuids.set(uuid, next);
        return next;
      });
  };
  const normalizeValue = (value: unknown): unknown => {
    if (typeof value === "string") return normalizeString(value);
    if (Array.isArray(value)) return value.map(normalizeValue);
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        typeof entry === "number" &&
        entry > EPOCH_MS_FLOOR &&
        (key === "timestamp" || key.endsWith("At"))
          ? shiftTime(entry)
          : normalizeValue(entry),
      ]),
    );
  };
  return loosened.map((entry) => {
    if (entry.type === "runtime_exit") return entry;
    const frame = normalizeValue(entry.frame);
    return { ...entry, frame: entry.type === "expect_outbound" ? frame : scrubInbound(frame) };
  });
}

/** Host-specific or T3-owned values in what T3 sends; replay accepts any value there. */
function looseOutbound(frame: unknown): unknown {
  if (!isRecord(frame) || !isRecord(frame.input)) return frame;
  const input = frame.input;
  if (frame.op === "app.launch" && isRecord(input.launch)) {
    return {
      ...frame,
      input: {
        ...input,
        launch: { ...input.launch, cwd: LUME_REPLAY_ANY, environment: LUME_REPLAY_ANY },
      },
    };
  }
  if (frame.op === "session.attach" && isRecord(input.extensionInputs)) {
    return { ...frame, input: { ...input, extensionInputs: LUME_REPLAY_ANY } };
  }
  if (
    frame.op === "session.send" &&
    isRecord(input.message) &&
    Array.isArray(input.message.content)
  ) {
    return {
      ...frame,
      input: {
        ...input,
        message: {
          ...input.message,
          content: input.message.content.map((part) =>
            isRecord(part) &&
            typeof part.text === "string" &&
            part.text.startsWith("<runtime_info>")
              ? { ...part, text: LUME_REPLAY_ANY }
              : part,
          ),
        },
      },
    };
  }
  return frame;
}

/** Keeps the catalog to the recorded model so a fixture does not pin a provider's whole list. */
function scrubInbound(frame: unknown): unknown {
  if (!isRecord(frame) || !isRecord(frame.result)) return frame;
  const result = frame.result;
  if (!Array.isArray(result.choices) || !("thinking" in result || "roles" in result)) return frame;
  return {
    ...frame,
    result: {
      ...result,
      choices: result.choices.filter((choice) => isRecord(choice) && choice.ref === model),
    },
  };
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function encodeTranscriptNdjson(transcript: ProviderReplayTranscript): string {
  const { entries, ...metadata } = transcript;
  return [
    encodeJson({ type: "transcript_start", ...metadata }),
    ...entries.map((entry) => encodeJson(entry)),
    "",
  ].join("\n");
}

// Follow wall time for live lume timers while retaining replay's TestClock steps.
const followWallClock = Effect.gen(function* () {
  while (true) {
    yield* TestClock.withLive(Effect.sleep(CLOCK_TICK));
    yield* TestClock.adjust(CLOCK_TICK);
  }
});

// lume settings a scenario needs in the disposable root, such as a short background deadline.
const SCENARIO_SETTINGS: Partial<Record<string, string>> = {
  lume_background: '{"version":1,"callDeadlineMs":2000}',
  lume_failed_turn:
    '{"version":1,"modelStallTimeoutMs":1,"modelRetry":{"maxRetries":0},"compaction":{"enabled":false}}',
  lume_compaction:
    '{"version":1,"compaction":{"enabled":true,"triggerTokens":9500,"keepRecentTokens":0}}',
};

const lumeCommand = (root: string, args: ReadonlyArray<string>) =>
  ChildProcess.make(command, [...commandArgs, ...args], {
    env: lumeRootEnvironment(root),
    extendEnv: true,
  });

const readLumeVersion = Effect.fn("LumeRecorder.readLumeVersion")(function* (root: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return (yield* spawner.string(lumeCommand(root, ["--version"]))).trim();
});

const readLumeCommit = Effect.gen(function* () {
  if (checkout === undefined) return null;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return (yield* spawner.string(
    ChildProcess.make("git", ["-C", checkout, "rev-parse", "HEAD"]),
  )).trim();
});

class RecorderError extends Schema.TaggedError<RecorderError>()("LumeRecorderError", {
  message: Schema.String,
}) {}

/** Reads only the `OPENROUTER_API_KEY=` line of the env file; nothing is evaluated or exported. */
const loadApiKey = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const envFile = readArgValue("--env-file") ?? `${home}/.env`;
  const text = yield* fs.readFileString(envFile);
  const line = text.split("\n").find((candidate) => candidate.startsWith(`${API_KEY_NAME}=`));
  const unquoted = line
    ?.slice(API_KEY_NAME.length + 1)
    .replace(/\r$/u, "")
    .replace(/^(["'])(.*)\1$/u, "$2");
  if (unquoted === undefined || unquoted === "") {
    return yield* new RecorderError({
      message: `${API_KEY_NAME} is missing or empty in ${envFile}`,
    });
  }
  return unquoted;
});

/** Fails without printing the key when the transcript carries it or an authorization header. */
const assertNoSecrets = (ndjson: string, apiKey: string) =>
  ndjson.includes(apiKey) || ndjson.includes("Bearer ")
    ? Effect.fail(
        new RecorderError({
          message: "Transcript contains the API key or a bearer token; nothing written.",
        }),
      )
    : Effect.void;

const record = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const apiKey = yield* loadApiKey;
  const root = yield* provisionLumeRecorderRoot({
    apiKey,
    settings: SCENARIO_SETTINGS[fixture.name],
    hostStop: (created) => lumeCommand(created, ["host", "stop", "--force"]),
  });
  const lumeVersion = yield* readLumeVersion(root);
  const lumeCommit = yield* readLumeCommit;
  const outputPath = readArgValue("--out") ?? (yield* path.fromFileUrl(variant.transcriptFile));
  const fixtureInput = fixture.buildInput();
  const workspace = yield* Effect.promise(() =>
    makeCheckpointWorkspace(`lume-record-${fixture.name}`, fixtureInput.workspaceFiles),
  );
  yield* Effect.addFinalizer(() =>
    fs.remove(workspace, { recursive: true, force: true }).pipe(Effect.ignore),
  );

  const entries: Array<ProviderReplayEntry> = [];
  const placeholder: ProviderReplayTranscript = {
    provider: LUME_PROVIDER,
    protocol: LUME_REPLAY_PROTOCOL,
    version: lumeVersion,
    scenario: fixture.name,
    entries: [],
  };
  const layerRecordingSpawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(Effect.service(ChildProcessSpawner.ChildProcessSpawner), (live) =>
      makeLumeRecordingSpawner(live, entries),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
  const environment = [
    ...Object.entries(lumeRootEnvironment(root)).map(([name, value]) => ({
      name,
      value,
      sensitive: false,
    })),
    { name: "LUME_MODEL", value: model, sensitive: false },
  ];

  const materializeInput = materializeFixtureInput({
    scenario: fixture.name,
    fixtureInput,
    driver: variant.driver,
    modelSelection: variant.modelSelection,
  }).pipe(Effect.provide(IdAllocator.layer));
  const continuationOptions =
    variant.runContinuationWorker === true ? { runContinuationWorker: true } : {};

  yield* Effect.gen(function* () {
    yield* followWallClock.pipe(Effect.forkScoped);
    const materialized = yield* materializeInput;
    yield* runOrchestratorV2ProviderReplayScenario(
      {
        name: `${fixture.name}/lume:record`,
        transcript: placeholder,
        commands: materialized.commands,
        steps: materialized.steps,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: { ...variant.runtimePolicyOverride, cwd: workspace },
      },
      {
        driver: LUME_PROVIDER,
        decodeTranscript: Effect.succeed,
        makeProviderAdapterRegistryLayer: () =>
          LumeAdapterV2Testkit.layer({
            commandPath: command,
            commandArgs,
            environment,
            spawner: layerRecordingSpawner,
          }),
      },
      continuationOptions,
    );
  }).pipe(Effect.scoped, provideDeterministicTestRuntime);

  const transcript = {
    ...placeholder,
    metadata: {
      generatedBy: "live-lume-recorder",
      lumeVersion,
      ...(lumeCommit === null ? {} : { lumeCommit }),
      model,
    },
    entries: normalizeEntries({ entries, root, workspace }),
  } satisfies ProviderReplayTranscript;

  const ndjson = encodeTranscriptNdjson(transcript);
  yield* assertNoSecrets(ndjson, apiKey);
  const rawPath = readArgValue("--raw-out");
  if (rawPath !== undefined) yield* fs.writeFileString(rawPath, ndjson);

  // Assert on normalized replay; the live projection has raw paths. Failed assertions keep the old fixture.
  yield* Effect.gen(function* () {
    const replayWorkspace = yield* checkpointWorkspace(fixture.name, fixtureInput.workspaceFiles);
    const materialized = yield* materializeInput;
    const replayResult = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name: `${fixture.name}/lume:verify`,
        transcript: yield* LumeOrchestratorReplayHarness.decodeTranscript(transcript),
        commands: materialized.commands,
        steps: materialized.steps,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: { ...variant.runtimePolicyOverride, cwd: replayWorkspace },
      },
      LumeOrchestratorReplayHarness,
      continuationOptions,
    );
    variant.assertOutput(replayResult, transcript);
  }).pipe(Effect.scoped, provideDeterministicTestRuntime);

  yield* fs.makeDirectory(path.dirname(outputPath), { recursive: true });
  yield* fs.writeFileString(outputPath, ndjson);
  yield* Console.log(`Wrote ${transcript.entries.length} lume replay entries to ${outputPath}`);
});

record.pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain);
