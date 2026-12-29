import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import { lumeSessionsDirectory, lumeUsageReader } from "./usage.ts";

const STARTED_AT = "2026-12-01T10:00:00.000Z";

const step = (
  seq: number,
  model: string,
  usage: Partial<Record<"input" | "read" | "write" | "output" | "reasoning", number>>,
  cost = { usd: 0, complete: true },
) => ({
  seq,
  v: 3,
  owner: "kernel",
  kind: "call.done",
  at: STARTED_AT,
  data: {
    kind: "callback",
    call: `model/${seq}/0`,
    value: {
      step: {
        meta: {
          model,
          usage: {
            inputTokens: usage.input ?? 0,
            cacheReadTokens: usage.read ?? 0,
            cacheWriteTokens: usage.write ?? 0,
            outputTokens: usage.output ?? 0,
            reasoningTokens: usage.reasoning ?? 0,
          },
          cost,
          timing: { startedAt: STARTED_AT },
        },
      },
    },
  },
});

/** A turn's own entry, which repeats its steps' sum. */
const turnTotal = (seq: number, inputTokens: number) => ({
  seq,
  v: 1,
  owner: "kernel",
  kind: "call.done",
  at: STARTED_AT,
  data: { value: { meta: { usage: { inputTokens, outputTokens: 1 } } } },
});

type Entry = { readonly seq: number };

const makeStore = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-lume-usage-" }),
  );
  const environment = { XDG_STATE_HOME: root };
  const directory = yield* lumeSessionsDirectory(environment);
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  const db = yield* Layer.build(
    NodeSqliteClient.layer({ filename: path.join(directory, "store.sqlite") }),
  ).pipe(Effect.map(Context.get(SqlClient.SqlClient)));
  for (const statement of [
    "PRAGMA journal_mode = WAL",
    "CREATE TABLE meta (epoch TEXT NOT NULL)",
    "INSERT INTO meta VALUES ('store-1')",
    "CREATE TABLE sessions (log TEXT PRIMARY KEY, last_seq INTEGER NOT NULL) WITHOUT ROWID",
    "CREATE TABLE entries (log TEXT, seq INTEGER, body TEXT, PRIMARY KEY (log, seq))",
    `CREATE TABLE entry_blocks (log TEXT, first_seq INTEGER, last_seq INTEGER, codec INTEGER,
       bytes BLOB, PRIMARY KEY (log, first_seq)) WITHOUT ROWID`,
  ]) {
    yield* db.unsafe(statement);
  }
  const append = Effect.fnUntraced(function* (log: string, entries: readonly Entry[]) {
    for (const entry of entries) {
      yield* db.unsafe("INSERT INTO entries VALUES (?, ?, ?)", [
        log,
        entry.seq,
        JSON.stringify(entry),
      ]);
    }
    yield* db.unsafe("INSERT OR REPLACE INTO sessions VALUES (?, ?)", [log, entries.at(-1)!.seq]);
  });
  const seal = Effect.fnUntraced(function* (log: string, codec: number, entries: readonly Entry[]) {
    const text = entries.map((entry) => JSON.stringify(entry)).join("\n");
    const [first, last] = [entries[0]!.seq, entries.at(-1)!.seq];
    yield* db.unsafe("DELETE FROM entries WHERE log = ? AND seq BETWEEN ? AND ?", [
      log,
      first,
      last,
    ]);
    yield* db.unsafe("INSERT INTO entry_blocks VALUES (?, ?, ?, ?, ?)", [
      log,
      first,
      last,
      codec,
      NodeZlib.zstdCompressSync(codec === 2 ? `${text}\n` : text),
    ]);
  });
  const input = {
    instances: [
      {
        instanceId: ProviderInstanceId.make("lume"),
        config: undefined,
        environment,
        configured: true,
      },
    ],
    settings: DEFAULT_SERVER_SETTINGS,
    windowStartMs: 0,
    retentionCutoffMs: 0,
    awaitRefresh: true,
  };
  return { root, db, append, seal, input };
});

/** Scans, then waits for the cache write, so nothing writes to a directory the test removes. */
const scanWith = Effect.fnUntraced(function* (
  reader: typeof lumeUsageReader,
  input: Effect.Success<typeof makeStore>["input"] & { readonly stateDir?: string },
) {
  if (reader.kind !== "scan") return yield* Effect.die("lume usage is a scan reader");
  const [source] = yield* reader.scan(input);
  if (input.stateDir !== undefined) yield* reader.awaitPersisted!(input.stateDir);
  return { ...source, records: source?.files?.flatMap((file) => file.records) ?? [] };
});

describe("lume usage", () => {
  it.effect("counts each model step once while its log grows and seals", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const first = [step(1, "openai-codex/gpt-6.2-sol", { input: 10 }), turnTotal(2, 10)];
      const second = [step(3, "openai-codex/gpt-6.2-sol", { input: 20 })];
      const third = [step(4, "openai-codex/gpt-6.2-sol", { input: 30 }), turnTotal(5, 50)];
      const keys = Effect.map(scanWith(lumeUsageReader, store.input), ({ status, records }) => {
        expect(status).toBeUndefined();
        return records.map(({ dedupeKey, totals }) => [dedupeKey, totals.uncachedInputTokens]);
      });

      yield* store.append("a", first);
      yield* store.seal("a", 1, first);
      yield* store.append("a", second);
      expect(yield* keys).toEqual([
        ["lume:a:1", 10],
        ["lume:a:3", 20],
      ]);

      yield* store.append("a", third);
      yield* store.seal("a", 2, [...second, ...third]);
      yield* store.append("b", [step(1, "openai-codex/gpt-6.2-sol", { input: 40 })]);
      expect(yield* keys).toEqual([
        ["lume:a:1", 10],
        ["lume:a:3", 20],
        ["lume:a:4", 30],
        ["lume:b:1", 40],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("splits input, names models as the rate table does and keeps only real costs", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      yield* store.append("a", [
        step(1, "anthropic-oauth/claude-opus-5-5#high", {
          input: 100,
          read: 70,
          write: 20,
          output: 9,
          reasoning: 4,
        }),
        step(2, "openai-codex/gpt-6.2-sol-ultrafast", { input: 1 }),
        step(3, "openai/gpt-6.2-sol-fast", { input: 1 }, { usd: 0.5, complete: true }),
        step(4, "command-code/deepseek/deepseek-v4.1-flash-fast", { input: 1 }),
        step(5, "groq/some-model", { input: 1 }, { usd: 0.5, complete: false }),
        // A stopped request that used nothing.
        step(6, "openai/gpt-6.2-sol", {}),
      ]);
      const { records } = yield* scanWith(lumeUsageReader, store.input);
      expect(records[0]).toEqual({
        provider: "lume",
        timestampMs: Date.parse(STARTED_AT),
        model: "claude-opus-5-5",
        sessionId: "a",
        totals: {
          uncachedInputTokens: 10,
          cachedInputTokens: 70,
          cacheCreationTokens: 20,
          outputTokens: 9,
          reasoningTokens: 4,
        },
        cacheCreation1hTokens: 20,
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: "lume:a:1",
      });
      expect(
        records
          .slice(1)
          .map((record) => [record.model, record.rateModel, record.speed, record.reportedCostUsd]),
      ).toEqual([
        ["gpt-6.2-sol", undefined, "ultrafast", null],
        ["gpt-6.2-sol", undefined, "fast", 0.5],
        ["deepseek/deepseek-v4.1-flash-fast", "deepseek-v4.1-flash-fast", "standard", null],
        ["some-model", undefined, "standard", null],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a block format it does not know as a failed source", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const entries = [step(1, "openai/gpt-6.2-sol", { input: 1 })];
      yield* store.append("a", entries);
      yield* store.seal("a", 3, entries);
      const scan = yield* scanWith(lumeUsageReader, store.input);
      expect(scan.status).toBe("failed");
      expect(scan.message).toContain("codec 3");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not read a sealed block again after a restart", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const input = { ...store.input, stateDir: store.root };
      const entries = [step(1, "openai/gpt-6.2-sol", { input: 1 })];
      yield* store.append("a", entries);
      yield* store.seal("a", 2, entries);
      yield* scanWith(lumeUsageReader, input);

      yield* store.db.unsafe("UPDATE entry_blocks SET bytes = x'00'");
      yield* store.append("a", [step(2, "openai/gpt-6.2-sol", { input: 2 })]);
      vi.resetModules();
      const restarted = yield* Effect.promise(() => import("./usage.ts"));
      const scan = yield* scanWith(restarted.lumeUsageReader, input);
      expect(scan.status).toBeUndefined();
      expect(scan.records.map((record) => record.dedupeKey)).toEqual(["lume:a:1", "lume:a:2"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops what no scan asks for any more from its cache", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = { ...store.input, stateDir: store.root };
      yield* store.append("kept", [step(1, "openai/gpt-6.2-sol", { input: 1 })]);
      yield* store.append("deleted", [step(1, "openai/gpt-6.2-sol", { input: 2 })]);
      yield* scanWith(lumeUsageReader, input);

      yield* store.db.unsafe("DELETE FROM sessions WHERE log = 'deleted'");
      const after = Date.parse(STARTED_AT) + 1;
      yield* scanWith(lumeUsageReader, {
        ...input,
        windowStartMs: after,
        retentionCutoffMs: after,
      });
      const cache = JSON.parse(
        yield* fileSystem.readFileString(path.join(store.root, "usage-lume-cache-v1.json")),
      ) as { stores: Record<string, { logs: unknown }> };
      const [storePath] = Object.keys(cache.stores).filter((key) => key.startsWith(store.root));
      expect(cache.stores[storePath!]!.logs).toEqual({ kept: { through: 1, steps: [] } });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["darwin", {}, "/home/me/Library/Application Support/lume/state/host-stack/sessions"],
    ["linux", {}, "/home/me/.local/state/lume/host-stack/sessions"],
    ["linux", { HOME: "/srv/other" }, "/srv/other/.local/state/lume/host-stack/sessions"],
    ["darwin", { XDG_STATE_HOME: "/state" }, "/state/lume/host-stack/sessions"],
    ["linux", { XDG_STATE_HOME: "state" }, "/home/me/.local/state/lume/host-stack/sessions"],
  ] as const)("finds the store on %s with %o", ([platform, environment, expected]) =>
    Effect.gen(function* () {
      expect(yield* lumeSessionsDirectory(environment)).toBe(expected);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.HomeDirectory, "/home/me"),
        ),
      ),
    ),
  );
});
