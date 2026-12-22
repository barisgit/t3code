import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
  type UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { LumeSettings } from "../settings.ts";

const STORE_FILE_NAME = "store.sqlite";
const CACHE_FILE_NAME = "usage-lume-cache-v1.json";
const BLOCK_PAGE_SIZE = 16;
const DECOMPRESS_CONCURRENCY = 4;
// Both are zstd frames of newline-separated entries; 2 also ends the last entry with a newline.
const BLOCK_CODECS: ReadonlySet<number> = new Set([1, 2]);

/**
 * One model step as the store records it: its seq, start (epoch ms) and model reference; input,
 * cache read, cache write, output and reasoning tokens, input counting both caches and output the
 * reasoning; and the USD cost, when lume priced the whole step.
 */
const Step = Schema.Tuple([
  Schema.Number,
  Schema.Number,
  Schema.String,
  Schema.Number,
  Schema.Number,
  Schema.Number,
  Schema.Number,
  Schema.Number,
  Schema.NullOr(Schema.Number),
]);
type Step = typeof Step.Type;

/** A log is append-only, so everything through `through` has been read for good. */
const LogUsage = Schema.Struct({ through: Schema.Number, steps: Schema.Array(Step) });
const StoreUsage = Schema.Struct({
  identity: Schema.String,
  sinceMs: Schema.Number,
  logs: Schema.Record(Schema.String, LogUsage),
});
const CacheFile = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), stores: Schema.Record(Schema.String, StoreUsage) }),
);
const decodeCacheFile = Schema.decodeUnknownEffect(CacheFile);
const encodeCacheFile = Schema.encodeEffect(CacheFile);

interface CachedStore {
  readonly identity: string;
  readonly sinceMs: number;
  readonly logs: Map<string, typeof LogUsage.Type>;
}

const stores = new Map<string, CachedStore>();
const loadedStateDirs = new Set<string>();
const unsavedStateDirs = new Set<string>();
// Concurrent scans of one store would each read every new entry.
const scanLock = Semaphore.makeUnsafe(1);
const saveLock = Semaphore.makeUnsafe(1);

class LumeStoreFormatError extends Schema.TaggedError<LumeStoreFormatError>()(
  "LumeStoreFormatError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const loadCache = Effect.fn("lumeUsageReader.loadCache")(function* (stateDir: string) {
  if (loadedStateDirs.has(stateDir)) return;
  loadedStateDirs.add(stateDir);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // An absent or unreadable cache only costs a full read of the store.
  const saved = yield* fileSystem
    .readFileString(path.join(stateDir, CACHE_FILE_NAME))
    .pipe(Effect.flatMap(decodeCacheFile), Effect.option);
  if (Option.isNone(saved)) return;
  for (const [storePath, { identity, sinceMs, logs }] of Object.entries(saved.value.stores)) {
    if (stores.has(storePath)) continue;
    stores.set(storePath, { identity, sinceMs, logs: new Map(Object.entries(logs)) });
  }
});

const saveCache = Effect.fn("lumeUsageReader.saveCache")(function* (stateDir: string) {
  if (!unsavedStateDirs.delete(stateDir)) return;
  const path = yield* Path.Path;
  yield* encodeCacheFile({
    version: 1,
    stores: Object.fromEntries(
      Array.from(stores, ([storePath, store]) => [
        storePath,
        { ...store, logs: Object.fromEntries(store.logs) },
      ]),
    ),
  }).pipe(
    Effect.flatMap((contents) =>
      writeFileStringAtomically({ filePath: path.join(stateDir, CACHE_FILE_NAME), contents }),
    ),
    Effect.catchCause((cause) => {
      unsavedStateDirs.add(stateDir);
      return Effect.logWarning("Could not save the lume usage cache.", cause);
    }),
  );
}, saveLock.withPermit);

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The model step an entry settles, if any. Every model call, a compaction's included, settles as
 * one `call.done` holding its step; turn results and outputs repeat the sums of those steps.
 */
function parseStep(body: string): Step | null {
  if (!body.includes('"call.done"') || !body.includes('"inputTokens"')) return null;
  const entry = object(JSON.parse(body));
  if (entry.owner !== "kernel" || entry.kind !== "call.done") return null;
  const meta = object(object(object(object(entry.data).value).step).meta);
  const usage = object(meta.usage);
  const startedAt = parseTimestampMs(object(meta.timing).startedAt) ?? parseTimestampMs(entry.at);
  if (typeof entry.seq !== "number" || typeof meta.model !== "string" || startedAt === null) {
    return null;
  }
  const cost = object(meta.cost);
  return [
    entry.seq,
    startedAt,
    meta.model,
    tokenCount(usage.inputTokens),
    tokenCount(usage.cacheReadTokens),
    tokenCount(usage.cacheWriteTokens),
    tokenCount(usage.outputTokens),
    tokenCount(usage.reasoningTokens),
    // Subscriptions record a complete cost of zero, which shared pricing estimates instead.
    cost.complete === true && typeof cost.usd === "number" && cost.usd > 0 ? cost.usd : null,
  ];
}

const parseSteps = (log: string, bodies: Iterable<string>) =>
  Effect.try({
    try: () => Array.from(bodies, parseStep).filter((step) => step !== null),
    catch: (cause) =>
      new LumeStoreFormatError({ detail: `Lume session ${log} holds an unreadable entry.`, cause }),
  });

const decompress = NodeUtil.promisify(NodeZlib.zstdDecompress);

const readBlock = Effect.fnUntraced(function* (log: string, codec: number, bytes: Uint8Array) {
  if (!BLOCK_CODECS.has(codec)) {
    return yield* new LumeStoreFormatError({
      detail: `Lume stores its sessions in a format (codec ${codec}) this version cannot read.`,
    });
  }
  const text = yield* Effect.tryPromise({
    try: () => decompress(bytes),
    catch: (cause) =>
      new LumeStoreFormatError({ detail: `Lume session ${log} holds an unreadable block.`, cause }),
  });
  return yield* parseSteps(log, text.toString("utf8").split("\n"));
});

/** The steps of `log` after `through`, up to `head`. */
const readLog = Effect.fnUntraced(function* (log: string, through: number, head: number) {
  const sql = yield* SqlClient.SqlClient;
  // Rows before blocks: a seal moves rows into a block, so an entry it moves between the two reads
  // is seen twice, never missed.
  const rows = yield* sql.unsafe<{ readonly body: string }>(
    `SELECT body FROM entries WHERE log = ? AND seq > ? AND instr(body, '"inputTokens"') > 0`,
    [log, through],
  );
  const steps = yield* parseSteps(
    log,
    rows.map((row) => row.body),
  );
  for (let after = through; ;) {
    const blocks = yield* sql.unsafe<{
      readonly last_seq: number;
      readonly codec: number;
      readonly bytes: Uint8Array;
    }>(
      `SELECT last_seq, codec, bytes FROM entry_blocks WHERE log = ? AND last_seq > ?
       ORDER BY first_seq LIMIT ${BLOCK_PAGE_SIZE}`,
      [log, after],
    );
    const read = yield* Effect.forEach(blocks, ({ codec, bytes }) => readBlock(log, codec, bytes), {
      concurrency: DECOMPRESS_CONCURRENCY,
    });
    steps.push(...read.flat());
    const last = blocks.at(-1);
    if (last === undefined || blocks.length < BLOCK_PAGE_SIZE) break;
    after = last.last_seq;
  }
  // Entries after `head` are the next scan's.
  const bySeq = new Map(
    steps.filter(([seq]) => seq > through && seq <= head).map((step) => [step[0], step]),
  );
  return [...bySeq.values()].sort(([a], [b]) => a - b);
});

/** Brings the cached usage of the store at `storePath` up to date; false when there is no store. */
const readStore = Effect.fn("lumeUsageReader.readStore")(function* (
  storePath: string,
  sinceMs: number,
  stateDir: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(storePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  if (info === undefined) return false;
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [meta] = yield* sql.unsafe<{ readonly epoch: string }>("SELECT epoch FROM meta");
    // The epoch names the store; the inode tells a restored copy, whose logs may be cut back.
    const identity = `${meta?.epoch}:${Option.getOrUndefined(info.ino)}`;
    const cached = stores.get(storePath);
    const reusable = cached?.identity === identity && cached.sinceMs <= sinceMs;
    const store: CachedStore = {
      identity,
      sinceMs,
      logs: reusable ? cached.logs : new Map(),
    };
    stores.set(storePath, store);
    const heads = yield* sql.unsafe<{ readonly log: string; readonly last_seq: number }>(
      "SELECT log, last_seq FROM sessions",
    );
    const listed = new Set(heads.map(({ log }) => log));
    for (const [log, usage] of store.logs) {
      const steps = usage.steps.filter(([, startedAt]) => startedAt >= sinceMs);
      if (!listed.has(log)) store.logs.delete(log);
      else if (steps.length < usage.steps.length) store.logs.set(log, { ...usage, steps });
      else continue;
      if (stateDir !== undefined) unsavedStateDirs.add(stateDir);
    }
    for (const { log, last_seq: head } of heads) {
      const { through, steps } = store.logs.get(log) ?? { through: 0, steps: [] };
      if (head <= through) continue;
      const added = yield* readLog(log, through, head);
      store.logs.set(log, {
        through: head,
        steps: [...steps, ...added].filter(([, startedAt]) => startedAt >= sinceMs),
      });
      if (stateDir !== undefined) unsavedStateDirs.add(stateDir);
    }
  }).pipe(
    // Reads on a worker, so a large store does not block the server's event loop.
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename: storePath, readonly: true, readerWorker: true }),
    ),
  );
  return true;
}, scanLock.withPermit);

// Lume lists an OpenAI model's service tiers as models of their own. Another provider's `-fast` is
// part of that model's name.
const OPENAI_PROVIDERS: ReadonlySet<string> = new Set(["openai", "openai-codex"]);
const OPENAI_SPEED = /-(ultrafast|fast)$/;
const ANTHROPIC_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "anthropic-oauth"]);

/** Reads `<provider>/<model>`, with an optional `#<thinking level>`. */
function describeModel(reference: string) {
  const [named = reference] = reference.split("#", 1);
  const slash = named.indexOf("/");
  const provider = named.slice(0, Math.max(0, slash));
  const id = named.slice(slash + 1);
  const speed = OPENAI_PROVIDERS.has(provider) ? OPENAI_SPEED.exec(id)?.[1] : undefined;
  return {
    provider,
    model: speed === undefined ? id : id.slice(0, -speed.length - 1),
    speed: (speed ?? "standard") as UsageSpeed,
  };
}

function usageRecord(log: string, step: Step): UsageRecord | null {
  const [seq, timestampMs, reference, input, cacheRead, cacheWrite, output, reasoning, usd] = step;
  const totals = {
    uncachedInputTokens: Math.max(0, input - cacheRead - cacheWrite),
    cachedInputTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
  };
  if (totalTokens(totals) === 0) return null;
  const { provider, model, speed } = describeModel(reference);
  return {
    provider: "lume",
    timestampMs,
    model,
    // A gateway names the maker its own way (`google/gemini-…`); the rate table knows the bare name.
    ...(model.includes("/") ? { rateModel: model.slice(model.lastIndexOf("/") + 1) } : {}),
    sessionId: log,
    totals,
    // Lume asks Anthropic for one-hour cache writes by default and does not record the lifetime.
    ...(ANTHROPIC_PROVIDERS.has(provider) ? { cacheCreation1hTokens: cacheWrite } : {}),
    reportedCostUsd: usd,
    speed,
    // A forked session links its source's entries instead of copying them, so each step has one place.
    dedupeKey: `lume:${log}:${seq}`,
  };
}

function* storeRecords(storePath: string, windowStartMs: number): Iterable<UsageRecord> {
  for (const [log, { steps }] of stores.get(storePath)?.logs ?? []) {
    for (const step of steps) {
      const record = step[1] >= windowStartMs ? usageRecord(log, step) : null;
      if (record !== null) yield record;
    }
  }
}

/** Where lume keeps its Session store for an instance's environment, by lume's own rules. */
export const lumeSessionsDirectory = Effect.fn("lumeSessionsDirectory")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home =
    (platform === "win32" ? environment.USERPROFILE : environment.HOME) ||
    (yield* HostProcess.HomeDirectory);
  const absolute = (value: string | undefined) =>
    value !== undefined && path.isAbsolute(value) ? value : undefined;
  const xdgState = absolute(environment.XDG_STATE_HOME);
  const platformState = () => {
    if (platform === "darwin") {
      return path.join(home, "Library", "Application Support", "lume", "state");
    }
    if (platform === "win32") {
      const local = absolute(environment.LOCALAPPDATA) ?? path.join(home, "AppData", "Local");
      return path.join(local, "lume");
    }
    return path.join(home, ".local", "state", "lume");
  };
  const state = xdgState === undefined ? platformState() : path.join(xdgState, "lume");
  return path.join(state, "host-stack", "sessions");
});

export type LumeUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const lumeUsageReader: ProviderUsageReader<LumeSettings, LumeUsageReaderEnv> = {
  kind: "scan",
  provider: "lume",
  awaitPersisted: saveCache,
  scan: Effect.fn("lumeUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
    fromMemory,
    stateDir,
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (stateDir !== undefined) yield* loadCache(stateDir);
    const directories = new Set<string>();
    for (const { environment } of instances) {
      const directory = yield* lumeSessionsDirectory(environment);
      directories.add(
        yield* fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => directory)),
      );
    }
    return yield* Effect.forEach(directories, (dir) =>
      Effect.gen(function* () {
        const storePath = path.join(dir, STORE_FILE_NAME);
        const files = () => [
          { path: storePath, records: [...storeRecords(storePath, windowStartMs)] },
        ];
        const saved = stores.get(storePath);
        if (fromMemory === true && saved !== undefined && saved.sinceMs <= windowStartMs) {
          return { dir, files: files(), refreshing: true as const };
        }
        const found = yield* readStore(
          storePath,
          Math.min(windowStartMs, retentionCutoffMs),
          stateDir,
        ).pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("Could not read lume usage.", error),
              error._tag === "LumeStoreFormatError"
                ? error.message
                : "Lume's session store could not be read.",
            ),
          ),
        );
        if (stateDir !== undefined) yield* Effect.forkDetach(saveCache(stateDir));
        if (found === false) return { dir, files: null };
        return {
          dir,
          files: files(),
          ...(found === true ? {} : { status: "failed" as const, message: found }),
        };
      }),
    );
  }),
};
