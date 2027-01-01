import { ConnectError, type ConnectedClient } from "@repo/session-client";
import type { AccountRow } from "@repo/session-model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  isProviderTextGenerationCapable,
  type ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts/server";
import { assert, describe, it } from "@effect/vitest";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  changeLumePreset,
  describeLumeSelection,
  INHERIT,
  lumePickerCapabilities,
  sentLumeSelection,
} from "../modelSelection.ts";
import { LumeSettings } from "../settings.ts";
import {
  connectionTo,
  INSTANCE_ID,
  isTerminal,
  layerTest,
  listedOnce,
  open,
  type Opened,
  sendTurn,
} from "./adapterHarness.testkit.ts";
import { makeLumeAdapterV2 } from "./adapter.ts";
import { lumeUsageLimitAccounts } from "./usageLimits.ts";
import type { LumeConnection } from "./connection.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";
import { lumeProviderModels, lumeSelect, readLumeCatalog } from "./selection.ts";
import {
  buildInitialLumeProviderSnapshot,
  lumeSnapshotChecks,
  lumeSnapshotModels,
  withLumeListed,
} from "./status.ts";

const decodeModel = Schema.decodeSync(ServerProviderModel);
const settings = Schema.decodeSync(LumeSettings)({ enabled: true });

const withCatalogue = () => {
  const host = new TestLumeHost();
  host.models = [
    { ref: "anthropic/fast", provider: "anthropic", name: "Fast", thinking: ["low", "high"] },
    { ref: "openai/plain", provider: "openai", name: "Plain", thinking: [] },
  ];
  host.roles = {
    roles: [
      { id: "coder", name: "Coder", model: "anthropic/fast" },
      { id: "scout", name: "Scout", model: "anthropic/fast#low" },
    ],
    presets: [{ id: "lean", name: "Lean", role: "coder", model: "openai/plain" }],
  };
  return host;
};

/** Runs one turn to its end under `model`. */
const turn = Effect.fnUntraced(function* (
  host: TestLumeHost,
  opened: Opened,
  ordinal: number,
  model: string,
  values: Record<string, string> = {},
) {
  const caps = lumeSnapshotModels(
    settings,
    (yield* SubscriptionRef.get(opened.connection.listed)).catalog,
  ).find((entry) => entry.slug === model)?.capabilities;
  const selections = Object.entries(values).map(([id, value]) => ({ id, value }));
  const options = caps
    ? buildExplicitProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({ caps, selections }),
        selections,
      )
    : selections;
  const sent = yield* sendTurn(host, opened, ordinal, {
    model: {
      instanceId: INSTANCE_ID,
      model,
      ...(options ? { options } : {}),
    },
  });
  const session = host.session();
  const item = session.start(sent.key);
  session.write((log) => log.end(item));
  yield* opened.takeEvent(isTerminal);
  return sent.providerTurn;
});

const accountsOf = (connection: LumeConnection) =>
  listedOnce(connection, ({ accounts }) => accounts !== undefined).pipe(
    Effect.map(({ accounts }) => lumeUsageLimitAccounts(accounts!, undefined)),
  );

describe("draft discovery", () => {
  it.effect("lists the selected folder without opening a session and tolerates older hosts", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const adapter = yield* makeLumeAdapterV2({
        instanceId: INSTANCE_ID,
        settings,
        environment: {},
        connector: host.connector,
      });
      const user = ["teach"];
      host.skills.user = user;
      assert.deepEqual(yield* adapter.skillsForCwd("/app"), user);
      host.projectSkills = (folder) => (folder === "/app" ? ["teach", "build"] : user);
      assert.deepEqual(yield* adapter.skillsForCwd("/app"), ["teach", "build"]);
      assert.deepEqual(yield* adapter.skillsForCwd("/other"), user);
      host.projectSkills = () => {
        throw new Error("Cannot read the folder");
      };
      const failure = yield* adapter.skillsForCwd("/app").pipe(Effect.flip);
      assert.include(failure.detail, "Cannot read the folder");
      assert.isEmpty(host.opens);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("joins T3's own drivers where it has one, and names other services without an id", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.providers = [
        ["openai-codex", "ChatGPT"],
        ["openrouter", "OpenRouter"],
      ].map(([id, label]) => ({
        topic: "models",
        key: `provider:${id}`,
        value: { kind: "provider", id: id!, label: label!, signIn: [] },
      }));
      host.accounts = (
        [
          ["openai-codex", "acc_codex", "me@example.com (acc_codex)", "me@example.com", "Pro 200"],
          ["anthropic-oauth", "acc_claude", "Work", "me@example.com", "Max 20x"],
          ["openrouter", "acc_router", "sk-or-…1234", "sk-or-…1234", undefined],
          ["custom", "acc_other", "Custom acc_other", undefined, undefined],
          ["bare", "acc_bare", "me@example.com", undefined, undefined],
        ] as const
      ).map(([provider, accountId, label, identity, plan]) => ({
        topic: "accounts",
        key: `account:${accountId}`,
        value: {
          provider,
          accountId,
          label,
          ...(identity ? { identity } : {}),
          ...(plan ? { plan } : {}),
          preferences: { priority: 1, off: false, ...(label === "Work" ? { label } : {}) },
        },
      }));
      const { catalog, accounts: read } = yield* listedOnce(
        yield* connectionTo(host.connector),
        (listed) => listed.catalog !== undefined && listed.accounts !== undefined,
      );
      const accounts = lumeUsageLimitAccounts(read!, catalog!.providerLabels);
      assert.deepEqual(
        accounts.map(({ driver, service, label, email, plan }) =>
          [driver, service?.label, label, email, plan].map((part) => part ?? null),
        ),
        [
          ["codex", null, null, "me@example.com", "ChatGPT Pro 200 Subscription"],
          ["claudeAgent", null, "Work", "me@example.com", "Claude Max 20x Subscription"],
          ["lume", "OpenRouter", "sk-or-…1234", null, null],
          ["lume", "Custom", null, null, null],
          ["lume", "bare", null, null, null],
        ],
      );
      assert.deepEqual(
        accounts.map(({ usageLimits }) => usageLimits.credentialFingerprint),
        [undefined, undefined, "openrouter:sk-or-…1234", undefined, undefined],
      );
      // An account that never reported quota is no failed read.
      for (const { usageLimits } of accounts) {
        assert.isEmpty(usageLimits.windows);
        assert.isUndefined(usageLimits.unavailable);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("keeps known logins during a failed restart and refreshes the same feed", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.accounts = [
        {
          topic: "accounts",
          key: "account:a",
          value: {
            accountId: "a",
            label: "Work",
            provider: "openai",
            quota: { status: "ok", windows: [{ id: "short", usedFraction: 0.31 }] },
          },
        },
      ];
      const connection = yield* connectionTo(host.connector);
      const read = connection.refreshAccounts.pipe(
        Effect.andThen(SubscriptionRef.get(connection.listed)),
        Effect.map(({ accounts }) => lumeUsageLimitAccounts(accounts!, undefined)),
      );
      const first = yield* read;
      assert.equal(first[0]?.usageLimits.windows[0]?.usedPercent, 31);
      host.accountsUnavailable = true;
      const [failed] = yield* read;
      assert.equal(failed?.id, "a");
      assert.equal(failed?.usageLimits.unavailable?.reason, "probeFailed");
      assert.isEmpty(failed!.usageLimits.windows);
      host.accountsUnavailable = false;
      assert.deepEqual(yield* read, first);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it("leaves out logins that cannot be used and keeps a key's identity when listing fails", () => {
    const row = (state: AccountRow["state"]): AccountRow => ({
      accountId: state,
      provider: "openrouter",
      label: "team",
      identity: "sk-or-…1234",
      state,
      source: "stored",
      models: "all",
      active: false,
      preferences: { label: "team", priority: 1, off: false },
    });
    const rows = (["ready", "saved", "needs-sign-in", "signed-out"] as const).map(row);
    const at = "2026-01-01T00:00:00.000Z";
    for (const failed of [false, true]) {
      const accounts = lumeUsageLimitAccounts({ rows, at, failed }, undefined);
      assert.deepEqual(
        accounts.map(({ id, usageLimits }) => [id, usageLimits.credentialFingerprint]),
        [
          ["ready", "openrouter:sk-or-…1234"],
          ["saved", "openrouter:sk-or-…1234"],
        ],
      );
    }
  });
  it.effect("gives windows the ids T3's own drivers use", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const window = (id: string, durationMinutes: number, meter?: string) => ({
        id,
        durationMinutes,
        ...(meter ? { meter } : {}),
        usedFraction: 0.5,
      });
      host.accounts = (
        [
          [
            "anthropic-oauth",
            [window("5h", 300), window("7d", 10080), window("7d_opus", 10080, "opus")],
          ],
          ["openai-codex", [window("secondary", 10080), window("spark/primary", 300, "GPT Spark")]],
        ] as const
      ).map(([provider, windows]) => ({
        topic: "accounts",
        key: `account:${provider}`,
        value: { provider, accountId: provider, label: provider, quota: { status: "ok", windows } },
      }));
      const accounts = yield* accountsOf(yield* connectionTo(host.connector));
      assert.deepEqual(
        accounts.map(({ usageLimits }) => usageLimits.windows.map(({ id, label }) => [id, label])),
        [
          [
            ["five_hour", "Session"],
            ["seven_day", "Weekly"],
            ["seven_day_opus", "Opus"],
          ],
          [
            ["spark/primary", "Session · GPT Spark"],
            ["secondary", "Weekly"],
          ],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("reports a listing whose account service is unavailable as failed", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.accounts = [
        { topic: "accounts", key: "status", value: { available: false, orphans: [] } },
      ];
      const connection = yield* connectionTo(host.connector);
      yield* connection.refreshAccounts;
      const listed = yield* SubscriptionRef.get(connection.listed);
      assert.isTrue(listed.accounts?.failed);
      const shown = (accounts: NonNullable<typeof listed.accounts>) =>
        withLumeListed({ usageLimitAccountsFailed: true } as never, settings, { accounts })
          .usageLimitAccountsFailed;
      assert.isTrue(shown(listed.accounts!));
      assert.isUndefined(shown({ ...listed.accounts!, failed: false }));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("separates email from labels and keeps blocked meters beside readable windows", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.accounts = [
        {
          topic: "accounts",
          key: "account:a",
          value: {
            accountId: "a",
            label: "a@example.com",
            identity: "a@example.com",
            provider: "openai",
            quota: {
              status: "ok",
              windows: [
                { id: "short", meter: "Pro", durationMinutes: 300, usedFraction: 0.31 },
                { id: "long", meter: "Pro", durationMinutes: 10080, usedFraction: 0.42 },
                { id: "capped", meter: "Other", durationMinutes: 10080, blocked: true },
              ],
            },
          },
        },
      ];
      const [account] = yield* accountsOf(yield* connectionTo(host.connector));
      assert.equal(account?.email, "a@example.com");
      assert.deepEqual(account?.service, { id: "openai", label: "openai" });
      assert.isUndefined(account?.label);
      assert.deepEqual(
        account?.usageLimits.windows.map((w) => [w.label, w.usedPercent]),
        [
          ["Session · Pro", 31],
          ["Weekly · Pro", 42],
        ],
      );
      assert.equal(account?.usageLimits.notice, "Weekly · Other: blocked");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect("keeps accounts separate and never turns unknown quota into zero", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.accounts = [
        { topic: "accounts", key: "status", value: { available: true } },
        ...["work", "home", "blocked"].map((accountId, index) => ({
          topic: "accounts",
          key: `account:${accountId}`,
          value: {
            accountId,
            provider: "openai",
            label: accountId,
            identity: "private",
            quota: {
              status: index === 1 ? "unreadable" : "ok",
              at: 1000,
              windows: [
                {
                  id: "weekly",
                  durationMinutes: 10080,
                  resetsAt: 2000,
                  ...(index === 2 ? { blocked: true } : { usedFraction: 0.31 }),
                },
              ],
            },
          },
        })),
      ];
      host.accountWatch = async function* () {
        if (host.accounts.length === 0) return;
        host.accounts = [];
        yield { cursor: "next", reset: true };
      };
      const changed = Promise.withResolvers<void>();
      const watch = host.accountWatch;
      host.accountWatch = async function* (options) {
        await changed.promise;
        yield* watch(options);
      };
      const connection = yield* connectionTo(host.connector);
      const rows = yield* accountsOf(connection);
      changed.resolve();
      yield* listedOnce(connection, ({ accounts }) => accounts?.rows.length === 0);
      assert.deepEqual(
        rows.map((row) => row.id),
        ["work", "home", "blocked"],
      );
      assert.deepEqual(rows[0]?.usageLimits.windows, [
        {
          id: "weekly",
          label: "Weekly",
          kind: "weekly",
          usedPercent: 31,
          windowDurationMins: 10080,
          resetsAt: "1970-01-01T00:00:02.000Z",
        },
      ]);
      for (const row of rows.slice(1)) {
        assert.isEmpty(row.usageLimits.windows);
      }
      assert.deepEqual(
        rows.map(({ usageLimits }) => usageLimits.unavailable?.reason ?? usageLimits.notice),
        [undefined, "probeFailed", "Weekly: blocked"],
      );
      assert.notInclude(JSON.stringify(rows), "private");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("lume model selection", () => {
  it("preserves preset-specific role defaults in the Auto snapshot only", () => {
    const { models } = withCatalogue();
    const main = { id: "main", name: "Main", color: "sky", model: "anthropic/fast#low" };
    const snapshot = lumeProviderModels({
      skills: [],
      models,
      presets: [{ ...main, id: "lean", name: "Lean", role: "main" }],
      roles: [
        { ...main, preset: "lean" },
        { id: "other", name: "Other" },
      ],
    }).map((model) => decodeModel(model));
    const resolved = { color: "sky", model: "anthropic/fast", thinking: "low" };
    assert.deepEqual(snapshot[0]?.lumeChoices, {
      presets: [{ id: "lean", name: "Lean", role: "main", ...resolved }],
      roles: [
        { id: "main", name: "Main", preset: "lean", ...resolved },
        { id: "other", name: "Other" },
      ],
    });
    assert.isUndefined(snapshot[1]?.lumeChoices);
  });

  it("never substitutes a catalogue head for a live selection", () => {
    const { models } = withCatalogue();
    const main = { id: "main", name: "Main", color: "sky", model: "anthropic/fast#low" };
    const snapshot = lumeProviderModels({
      skills: [],
      models,
      presets: [{ ...main, id: "lean", name: "Lean", role: "main" }],
      roles: [
        { ...main, preset: "lean" },
        { id: "other", name: "Other", model: "openai/plain" },
      ],
    });
    const preset = [{ id: "preset", value: "lean" }];
    const caps = lumePickerCapabilities(snapshot, snapshot[0]?.capabilities ?? {}, preset);
    const roles = caps.optionDescriptors?.find((d) => d.id === "role");
    assert.deepEqual(roles?.type === "select" && roles.options.map((o) => o.id), ["main"]);
    assert.deepEqual(
      changeLumePreset(snapshot, [...preset, { id: "role", value: "other" }]),
      preset,
    );
    assert.deepEqual(describeLumeSelection(snapshot, "default", preset), {
      preset: "Lean",
      role: undefined,
      presetColor: main.color,
      roleColor: undefined,
      model: undefined,
      thinking: undefined,
    });
    assert.equal(describeLumeSelection(snapshot, "openai/plain", preset).thinking, undefined);
    assert.equal(
      describeLumeSelection(snapshot, "default", [...preset, { id: "thinking", value: "high" }])
        .thinking,
      "high",
    );
    assert.equal(
      describeLumeSelection(snapshot, "default", [{ id: "role", value: "other" }]).model,
      undefined,
    );
    assert.equal(describeLumeSelection([], "default", preset).preset, "lean");
    const inherited = [{ id: "role", value: "main" }];
    assert.deepEqual(changeLumePreset(snapshot, inherited), inherited);
    const menu = lumePickerCapabilities(snapshot, snapshot[0]?.capabilities ?? {}, inherited);
    const role = getProviderOptionDescriptors({ caps: menu, selections: inherited }).find(
      (d) => d.id === "role",
    );
    assert.equal(role?.currentValue, "main");
    const stale = [...preset, { id: "role", value: "other" }];
    const menuWithStale = lumePickerCapabilities(snapshot, snapshot[0]?.capabilities ?? {}, stale);
    const staleRole = getProviderOptionDescriptors({ caps: menuWithStale, selections: stale }).find(
      (d) => d.id === "role",
    );
    assert.equal(staleRole?.currentValue, "other");
    assert.isTrue(
      staleRole?.type === "select" &&
        staleRole.options.some((o) => o.label === "other (not eligible)"),
    );
  });

  it("keeps a retired preset and an unoffered level explicit, resettable and independent", () => {
    const { models } = withCatalogue();
    const snapshot = lumeProviderModels({
      skills: [],
      models,
      presets: [{ id: "lean", name: "Lean", role: "main" }],
      roles: [
        { id: "main", name: "Main", preset: "lean" },
        { id: "other", name: "Other" },
      ],
    });
    const stale = [
      { id: "preset", value: "retired" },
      { id: "role", value: "other" },
      { id: "thinking", value: "max" },
    ];
    const caps = lumePickerCapabilities(snapshot, snapshot[0]?.capabilities ?? {}, stale, true);
    const shown = getProviderOptionDescriptors({ caps, selections: stale });
    assert.deepEqual(
      shown.map((d) => [
        d.id,
        d.currentValue,
        d.type === "select" ? d.options.find((o) => o.id === d.currentValue)?.label : undefined,
      ]),
      [
        ["preset", "retired", "retired (unavailable)"],
        ["role", "other", "Other"],
        ["thinking", "max", "max (unavailable)"],
      ],
    );
    // The traits picker writes the value it changed and every pinned one as shown.
    const pick = (id: string, value: string) =>
      buildExplicitProviderOptionSelectionsFromDescriptors(
        shown.map((d) => (d.id === id && d.type === "select" ? { ...d, currentValue: value } : d)),
        stale,
      );
    assert.deepEqual(pick("role", "main"), [
      { id: "preset", value: "retired" },
      { id: "role", value: "main" },
      { id: "thinking", value: "max" },
    ]);
    assert.deepEqual(pick("preset", "@inherit")?.[0], { id: "preset", value: "@inherit" });
    assert.deepEqual(pick("thinking", "@inherit")?.[2], { id: "thinking", value: "@inherit" });
  });

  it("keeps a pin shown and resettable after the catalogue drops its last choice of that kind", () => {
    const snapshot = lumeProviderModels({
      skills: [],
      models: [{ ref: "openai/plain", provider: "openai", name: "Plain", thinking: [] }],
      presets: [],
      roles: [],
    });
    const pins = [
      { id: "preset", value: "retired" },
      { id: "thinking", value: "max" },
    ];
    const plain = snapshot.find((model) => model.slug === "openai/plain");
    assert.deepEqual(plain?.capabilities?.optionDescriptors, []);
    const caps = lumePickerCapabilities(snapshot, plain?.capabilities ?? {}, pins, true);
    const shown = getProviderOptionDescriptors({ caps, selections: pins });
    assert.deepEqual(
      shown.map((d) => [d.id, d.currentValue, d.type === "select" && d.options.map((o) => o.id)]),
      [
        ["preset", "retired", ["@inherit", "retired"]],
        ["thinking", "max", ["@inherit", "max"]],
      ],
    );
    const reset = (id: string) =>
      buildExplicitProviderOptionSelectionsFromDescriptors(
        shown.map((d) =>
          d.id === id && d.type === "select" ? { ...d, currentValue: INHERIT } : d,
        ),
        pins,
      );
    assert.deepEqual(reset("preset"), [
      { id: "preset", value: INHERIT },
      { id: "thinking", value: "max" },
    ]);
    assert.deepEqual(reset("thinking"), [
      { id: "preset", value: "retired" },
      { id: "thinking", value: INHERIT },
    ]);
    // Nothing pinned, nothing offered: no control to show.
    assert.deepEqual(lumePickerCapabilities(snapshot, plain?.capabilities ?? {}, []), {
      optionDescriptors: [],
    });
  });

  it.effect.each([false, true])(
    "publishes models and controls before opening any Session (retry: %s)",
    (retry) =>
      Effect.gen(function* () {
        const host = withCatalogue();
        let attempts = 0;
        const connection = yield* connectionTo(async (signal) => {
          if (retry && ++attempts === 1) throw new ConnectError("unreachable", "Starting");
          return host.connector(signal);
        });
        const { catalog } = yield* listedOnce(connection, (listed) => listed.catalog !== undefined);
        const models = lumeSnapshotModels(settings, catalog);
        assert.deepEqual(
          models.map((model) => model.slug),
          ["default", "anthropic/fast", "openai/plain"],
        );
        assert.deepEqual(
          models[0]?.capabilities?.optionDescriptors?.map((d) => d.id),
          ["preset", "role", "thinking"],
        );
        assert.deepEqual(host.opens, []);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads the catalogue again on a new Client while no thread is open", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const connection = yield* connectionTo(host.connector);
      const reads = (generatesText: boolean) =>
        listedOnce(connection, ({ catalog }) => catalog?.generatesText === generatesText);
      yield* reads(false);
      host.extensionOperations = ["ai.generate"];
      yield* Effect.promise(() => host.dropConnection());
      yield* reads(true);
      host.extensionOperations = [];
      yield* Effect.promise(() => host.dropConnection());
      yield* reads(false);
      assert.deepEqual(host.opens, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers lume for text generation unless its host lacks ai.generate", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const base = {
        ...(yield* buildInitialLumeProviderSnapshot(settings)),
        instanceId: INSTANCE_ID,
        driver: ProviderDriverKind.make("lume"),
      };
      const client = yield* Effect.acquireRelease(
        Effect.promise(() => host.connector(new AbortController().signal)),
        (connected) => Effect.promise(() => connected.close()),
      );
      const supported = Effect.promise(() => readLumeCatalog(client)).pipe(
        Effect.map((catalog) =>
          isProviderTextGenerationCapable(withLumeListed(base, settings, { catalog })),
        ),
      );
      // Until lume answered, T3 asks it rather than passing it over.
      assert.isTrue(isProviderTextGenerationCapable(base));
      host.extensionOperations = ["mcp.clientServers", "ai.models"];
      assert.isFalse(yield* supported);
      host.extensionOperations = ["ai.generate"];
      assert.isTrue(yield* supported);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps what lume listed through refreshes, which share one account read", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      host.accounts = [
        {
          topic: "accounts",
          key: "account:work",
          value: { accountId: "work", label: "Work", provider: "openai" },
        },
      ];
      host.accountNext = (page) => (page === undefined ? "two" : undefined);
      const connection = yield* connectionTo(host.connector);
      yield* listedOnce(
        connection,
        ({ catalog, accounts }) => catalog !== undefined && accounts !== undefined,
      );
      const probe = {
        ...(yield* buildInitialLumeProviderSnapshot(settings)),
        instanceId: INSTANCE_ID,
        driver: ProviderDriverKind.make("lume"),
        status: "ready" as const,
        installed: true,
      };
      const checks = lumeSnapshotChecks(connection, settings, Effect.succeed(probe));
      const provider = yield* makeManagedServerProvider<LumeSettings>({
        resolveMaintenance: () =>
          Effect.succeed(
            makeManualOnlyProviderMaintenanceCapabilities({
              provider: probe.driver,
              packageName: null,
            }),
          ),
        getSettings: Effect.succeed(settings),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(probe),
        refreshOnInterval: false,
        ...checks,
      });
      const shown = (snapshot: ServerProvider) => [
        snapshot.models.length,
        isProviderTextGenerationCapable(snapshot),
        snapshot.usageLimitAccounts?.length,
      ];
      // A periodic check publishes this as it is.
      assert.deepEqual(shown(yield* checks.checkProvider), [3, false, 2]);
      const next = (ready: (snapshot: ServerProvider) => boolean) =>
        provider.streamChanges.pipe(
          Stream.filter(ready),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.forkScoped({ startImmediately: true }),
        );

      const answered = Promise.withResolvers<void>();
      host.accountHold = answered.promise;
      const reads = host.accountReads.length;
      const emptied = yield* next(({ usageLimitAccounts }) => usageLimitAccounts?.length === 0);
      // Neither refresh waits for lume to answer.
      yield* provider.refresh;
      yield* provider.refreshUsage!();
      yield* Effect.promise(() => host.until(() => host.accountReads.length > reads));
      const joining = yield* Effect.forEach([1, 2, 3], () =>
        connection.refreshAccounts.pipe(Effect.forkScoped({ startImmediately: true })),
      );
      yield* connection.readCatalog(yield* Effect.promise(connection.client), true);
      assert.deepEqual(shown(yield* provider.getSnapshot), [3, false, 2]);
      host.accounts = [];
      answered.resolve();
      yield* Fiber.joinAll(joining);
      assert.deepEqual(shown(yield* Fiber.join(emptied)), [3, false, 0]);
      assert.deepEqual(host.accountReads.slice(reads), [undefined, "two"]);

      // An upgraded lume that can generate text says so on its next Client.
      const upgraded = yield* next(isProviderTextGenerationCapable);
      host.extensionOperations = ["ai.generate"];
      yield* Effect.promise(() => host.dropConnection());
      yield* Fiber.join(upgraded);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a catalogue whose reader went away, before the accounts are listed", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      host.accountHold = new Promise(() => {});
      const connection = yield* connectionTo(host.connector);
      const { accounts } = yield* listedOnce(connection, ({ catalog }) => catalog !== undefined);
      assert.isUndefined(accounts);
      const client = yield* Effect.promise(connection.client);
      host.models = host.models.slice(1);
      const reading = yield* connection
        .readCatalog(client, true)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.interrupt(reading);
      yield* listedOnce(connection, ({ catalog }) => catalog?.models.length === 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "dispatches normalized preset, parentless role and thinking independently of model",
    () =>
      Effect.gen(function* () {
        const host = withCatalogue();
        host.startPreset = "lean";
        const opened = yield* open(host);
        const { catalog } = yield* listedOnce(
          opened.connection,
          (listed) => listed.catalog !== undefined,
        );
        const models = lumeSnapshotModels(settings, catalog);
        assert.deepEqual(
          models.map((model) => model.slug),
          ["default", "anthropic/fast", "openai/plain"],
        );
        assert.equal(models[0]?.name, "Auto");
        assert.equal(describeLumeSelection(models, "default", [], true).model, "Auto");
        assert.isUndefined(describeLumeSelection(models, "default", []).preset);

        const choices = (index: number) =>
          models[index]?.capabilities?.optionDescriptors?.map((d) => [
            d.id,
            ...(d.type === "select" ? d.options.map((o) => o.id) : []),
          ]);
        assert.deepEqual(choices(0), [
          ["preset", "@inherit", "lean"],
          ["role", "@inherit", "coder", "scout"],
          ["thinking", "@inherit", "low", "high"],
        ]);
        assert.deepEqual(choices(2), choices(0)?.slice(0, 2));
        const all = { preset: "lean", role: "scout", thinking: "high" };
        yield* turn(host, opened, 1, "anthropic/fast", all);
        yield* turn(host, opened, 2, "anthropic/fast", all);
        assert.deepEqual(host.selects, [{ session: "session-1", model: "anthropic/fast", ...all }]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("draft preview asks for edits only, and never opens or changes a Session", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      host.roles = {
        ...host.roles,
        preview: { preset: "lean", role: "scout", model: "anthropic/fast", thinking: "low" },
      };
      const adapter = yield* makeLumeAdapterV2({
        instanceId: INSTANCE_ID,
        settings,
        environment: {},
        connector: host.connector,
      });
      const draft = { instanceId: INSTANCE_ID, model: "default" };
      const opening = yield* adapter.previewSelection!(draft);
      assert.isTrue(opening.autoModel && opening.autoThinking);
      assert.equal(opening.resolved.model, "anthropic/fast");
      const pin = yield* adapter.previewSelection!({
        ...draft,
        model: "anthropic/fast",
        options: [{ id: "thinking", value: "low" }],
      });
      assert.isFalse(pin.autoModel || pin.autoThinking);
      assert.deepEqual(host.previews, [{}, { model: "anthropic/fast", thinking: "low" }]);
      assert.deepEqual(host.opens, []);
      assert.deepEqual(host.selects, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("an untouched draft reads running without selecting or opening a second session", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      host.startPreset = "lean";
      const opened = yield* open(host);
      host.session().running = {
        preset: "lean",
        role: "scout",
        model: "anthropic/fast",
        thinking: "low",
      };
      const current = yield* opened.adapter.watchSelection!(host.session().id).pipe(Stream.runHead);
      assert.deepEqual(Option.getOrThrow(current).resolved.options, [
        { id: "preset", value: "lean" },
        { id: "role", value: "scout" },
        { id: "thinking", value: "low" },
      ]);
      yield* turn(host, opened, 1, "default");
      assert.deepEqual(host.selects, []);
      assert.equal(host.opens.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("resumes a non-root role and follows an external switch without replaying picks", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const first = yield* open(host);
      const session = host.session();
      const resolved = {
        v: 1,
        preset: "lean",
        role: "scout",
        model: "anthropic/fast",
        thinking: "low",
      };
      session.write((log) => log.noteSwitch({ agent: "scout", resolved }));
      session.running = resolved;
      const reopened = yield* open(host, first.providerThread);
      const values = yield* reopened.adapter.watchSelection!(session.id).pipe(Stream.toPull);
      const initial = (yield* values)[0];
      assert.isTrue(initial?.autoModel);
      assert.deepEqual(initial?.resolved, {
        instanceId: INSTANCE_ID,
        model: "anthropic/fast",
        options: [
          { id: "preset", value: "lean" },
          { id: "role", value: "scout" },
          { id: "thinking", value: "low" },
        ],
      });
      yield* turn(host, reopened, 1, "openai/plain", { preset: "lean" });
      assert.deepEqual(host.selects, []);
      session.running = {
        model: "openai/plain",
        preset: "lean",
        role: "scout",
        overrides: ["model"],
      };
      session.write((log) =>
        log.noteSwitch({
          model: "openai/plain",
          resolved: { v: 1, preset: "lean", role: "scout", model: "openai/plain" },
        }),
      );
      assert.equal((yield* values)[0]?.resolved.model, "openai/plain");
      yield* turn(host, reopened, 2, "anthropic/fast", { thinking: "high" });
      assert.deepEqual(host.selects, []);
      const cold = yield* makeLumeAdapterV2({
        instanceId: INSTANCE_ID,
        settings,
        environment: {},
        connector: host.connector,
      });
      const observed = yield* cold.watchSelection!(session.id).pipe(Stream.runHead);
      assert.equal(Option.getOrThrow(observed).resolved.model, "openai/plain");
      yield* cold.editSelection!(session.id, "thinking", "high");
      assert.deepEqual(host.selects, [{ session: session.id, thinking: "high" }]);
      yield* cold.editSelection!(session.id, "model", "default");
      yield* cold.editSelection!(session.id, "thinking", INHERIT);
      assert.deepEqual(host.selects.slice(-2), [
        { session: session.id, auto: "model" },
        { session: session.id, auto: "thinking" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a fresh draft offers its choices once; a retry after refusal writes no pins", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const opened = yield* open(host);
      host.refuseSelection = () => "Unsupported level";
      const model = {
        instanceId: INSTANCE_ID,
        model: "default",
        options: [{ id: "thinking", value: "high" }],
      };
      const failure = yield* sendTurn(host, opened, 1, { model }).pipe(Effect.flip);
      assert.match(String(failure.cause), /Unsupported level/);
      assert.deepEqual(host.session().sends, []);
      delete host.refuseSelection;
      host.session().running = { model: "openai/plain" };
      // The retry carries the picker's displayed host values, which are not the user's edits.
      const shown = { instanceId: INSTANCE_ID, model: "openai/plain" };
      const sent = yield* sendTurn(host, opened, 2, { model: shown });
      const item = host.session().start(sent.key);
      host.session().write((log) => log.end(item));
      yield* opened.takeEvent(isTerminal);
      assert.deepEqual(host.selects, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("applies a pick made since the last send once, and never one the Session showed", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const automatic = { instanceId: INSTANCE_ID, model: "default" };
      const plain = { instanceId: INSTANCE_ID, model: "openai/plain" };
      const first = yield* open(host);
      yield* turn(host, first, 1, "default");
      const opened = yield* open(host, first.providerThread);
      const session = host.session();
      const send = Effect.fnUntraced(function* (
        ordinal: number,
        previous: ModelSelection,
        model: ModelSelection,
      ) {
        const { key } = yield* sendTurn(host, opened, ordinal, { model, previous });
        const item = session.start(key);
        session.write((log) => log.end(item));
        yield* opened.takeEvent(isTerminal);
      });
      const switchInLume = (model: string, thinking: string) => {
        session.running = { model, thinking };
        session.write((log) =>
          log.noteSwitch({ model, thinking, resolved: { v: 1, model, thinking } }),
        );
      };
      const picks = [{ session: session.id, model: "openai/plain" }];

      yield* send(2, automatic, plain);
      assert.deepEqual(host.selects, picks);

      switchInLume("anthropic/fast", "low");
      yield* send(3, plain, plain);
      assert.deepEqual(host.selects, picks, "an old pick is not replayed");
      yield* send(4, plain, {
        ...automatic,
        model: "anthropic/fast",
        options: [{ id: "thinking", value: "low" }],
      });
      assert.deepEqual(host.selects, picks, "what the picker shows is no pick");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends what lume chooses itself as Auto, so an edit reaches lume once", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const opened = yield* open(host);
      const session = host.session();
      let stored: ModelSelection = { instanceId: INSTANCE_ID, model: "default" };
      yield* turn(host, opened, 1, "default");
      const edit = opened.adapter.editSelection!;
      const send = Effect.fnUntraced(function* (
        ordinal: number,
        running: NonNullable<typeof session.running>,
      ) {
        session.running = { preset: "lean", role: "scout", ...running };
        const live = Option.getOrThrow(
          yield* opened.adapter.watchSelection!(session.id).pipe(Stream.runHead),
        );
        const model = sentLumeSelection(live.resolved, live, stored);
        const { key } = yield* sendTurn(host, opened, ordinal, { model, previous: stored });
        const item = session.start(key);
        session.write((log) => log.end(item));
        yield* opened.takeEvent(isTerminal);
        stored = model;
        return [model.model, model.options?.find(({ id }) => id === "thinking")?.value];
      });
      const role = { model: "anthropic/fast", thinking: "low" };

      assert.deepEqual(yield* send(2, role), ["default", undefined]);
      assert.deepEqual(host.selects, []);
      yield* edit(session.id, "thinking", "high");
      assert.deepEqual(yield* send(3, { ...role, thinking: "high", overrides: ["thinking"] }), [
        "default",
        "high",
      ]);
      yield* edit(session.id, "model", "openai/plain");
      assert.deepEqual(
        yield* send(4, { model: "openai/plain", thinking: "low", overrides: ["model"] }),
        ["openai/plain", undefined],
      );
      yield* edit(session.id, "model", "default");
      assert.deepEqual(yield* send(5, role), ["default", undefined]);
      assert.deepEqual(host.selects, [
        { session: session.id, thinking: "high" },
        { session: session.id, model: "openai/plain" },
        { session: session.id, auto: "model" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers a first pick again when the connection was lost while lume took it", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const opened = yield* open(host);
      const model = { instanceId: INSTANCE_ID, model: "openai/plain" };
      host.refuseSelection = () => {
        void host.dropConnection();
        return "never answered";
      };
      const failure = yield* sendTurn(host, opened, 1, { model }).pipe(Effect.flip);
      assert.notMatch(String(failure.cause), /never answered/);
      assert.deepEqual(host.session().sends, []);
      delete host.refuseSelection;
      yield* sendTurn(host, opened, 2, { model });
      assert.deepEqual(host.selects, [{ session: "session-1", model: "openai/plain" }]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it("keeps the last catalogue of a part whose read failed", async () => {
    const { models, roles } = withCatalogue();
    const failing = new Set<string>();
    const answer = async <A>(part: string, value: A) => {
      if (failing.has(part)) throw new Error("transient read failure");
      return value;
    };
    const items = models.map((model) => ({
      topic: "models",
      key: model.ref,
      value: { kind: "model", ...model },
    }));
    const operations = [{ contract: "ai", operation: "generate" }];
    const client = {
      host: { list: () => answer("models", { items }) },
      extensions: { describe: () => answer("extensions", { operations }) },
      roles: {
        catalogue: ({ preset }: { readonly preset?: string }) =>
          answer(preset ?? "roles", preset === undefined ? roles : { ...roles, presets: [] }),
      },
    } as unknown as ConnectedClient;
    const read = await readLumeCatalog(client);
    assert.equal(read.models.length, 2);
    assert.deepEqual(
      read.roles.map((role) => [role.id, role.preset]),
      [
        ["coder", undefined],
        ["scout", undefined],
        ["coder", "lean"],
        ["scout", "lean"],
      ],
    );
    assert.isTrue(read.generatesText);
    for (const part of ["models", "roles", "lean", "extensions"]) {
      failing.clear();
      failing.add(part);
      assert.deepEqual(await readLumeCatalog(client, read), read, part);
    }
    failing.add("models").add("roles").add("extensions");
    assert.deepEqual(await readLumeCatalog(client), {
      models: [],
      presets: [],
      roles: [],
      skills: [],
      generatesText: undefined,
      promptContext: false,
    });
  });

  it("decodes saved model aliases without listing them", () => {
    assert.deepEqual(
      lumeProviderModels(undefined).map((model) => model.slug),
      ["default"],
    );
    assert.deepEqual(lumeSelect({ instanceId: INSTANCE_ID, model: "role:lean/coder" }), {
      preset: "lean",
      role: "coder",
    });
    assert.deepEqual(lumeSelect({ instanceId: INSTANCE_ID, model: "role:coder" }), {
      role: "coder",
    });
  });
});
