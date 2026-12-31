import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { LumeSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { LumeConnection, LumeListed } from "./connection.ts";
import { type LumeCatalog, lumeCustomModelCapabilities, lumeProviderModels } from "./selection.ts";
import { lumeSlashCommands } from "./slashCommands.ts";
import { lumeUsageLimitAccounts } from "./usageLimits.ts";

/** Auto and real models share the host's preset and role controls. */
export const lumeSnapshotModels = (settings: LumeSettings, catalog: LumeCatalog | undefined) =>
  providerModelsFromSettings(
    lumeProviderModels(catalog),
    settings.customModels,
    lumeCustomModelCapabilities(catalog),
  );

/** `snapshot` with what lume listed on the instance's connection. */
export const withLumeListed = (
  snapshot: ServerProvider,
  settings: LumeSettings,
  { catalog, accounts }: LumeListed,
): ServerProvider => ({
  ...snapshot,
  models: lumeSnapshotModels(settings, catalog),
  slashCommands: lumeSlashCommands(catalog?.skills ?? []),
  ...(catalog?.generatesText === false ? { supportsTextGeneration: false } : {}),
  ...(accounts
    ? { usageLimitAccounts: lumeUsageLimitAccounts(accounts, catalog?.providerLabels) }
    : {}),
});

/** How an instance's snapshot is kept: `check` says whether lume runs, the connection the rest. */
export const lumeSnapshotChecks = <E, R>(
  connection: Pick<LumeConnection, "listed" | "refreshAccounts">,
  settings: LumeSettings,
  check: Effect.Effect<ServerProvider, E, R>,
) => {
  const complete = (snapshot: ServerProvider) =>
    Effect.map(SubscriptionRef.get(connection.listed), (listed) =>
      withLumeListed(snapshot, settings, listed),
    );
  return {
    checkProvider: Effect.flatMap(check, complete),
    // A refresh shows the accounts it asked for.
    awaitEnrichmentOnRefresh: true,
    enrichSnapshot: (pass: {
      readonly snapshot: ServerProvider;
      readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
      readonly signalEnriched: Effect.Effect<void>;
    }) => {
      const publish = Effect.flatMap(complete(pass.snapshot), pass.publishSnapshot);
      return Effect.all(
        [
          SubscriptionRef.changes(connection.listed).pipe(Stream.runForEach(() => publish)),
          connection.refreshAccounts.pipe(
            Effect.andThen(publish),
            Effect.andThen(pass.signalEnriched),
          ),
        ],
        { concurrency: "unbounded", discard: true },
      );
    },
  };
};

/** The models T3 offers; `checkProvider` opens no Session. */
function snapshot(settings: LumeSettings, checkedAt: string, probe: ProviderProbeResult) {
  return buildServerProvider({
    driver: ProviderDriverKind.make("lume"),
    presentation: {
      displayName: "lume",
      showInteractionModeToggle: false,
      supportedRuntimeModes: ["full-access"],
      reportsContextWindow: true,
      supportsConversationRollback: false,
    },
    enabled: settings.enabled,
    checkedAt,
    models: lumeSnapshotModels(settings, undefined),
    slashCommands: lumeSlashCommands([]),
    probe,
  });
}

export const buildInitialLumeProviderSnapshot = Effect.fn("LumeProvider.initialSnapshot")(
  function* (settings: LumeSettings) {
    return snapshot(settings, DateTime.formatIso(yield* DateTime.now), {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking lume CLI availability..."
        : "lume is disabled in T3 Code settings.",
    });
  },
);

export const checkLumeProviderStatus = Effect.fn("LumeProvider.checkStatus")(function* (
  settings: LumeSettings,
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled)
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "lume is disabled in T3 Code settings.",
    });
  const command = settings.commandPath || "lu";
  const env = providerProbeEnvironment(environment);
  const result = yield* Effect.gen(function* () {
    const spawn = yield* resolveSpawnCommand(command, ["--version"], { env });
    return yield* spawnAndCollect(
      command,
      ChildProcess.make(spawn.command, spawn.args, { env, extendEnv: false, shell: spawn.shell }),
    );
  }).pipe(Effect.timeoutOption("10 seconds"), Effect.result);
  if (Result.isFailure(result) || Option.isNone(result.success)) {
    const missing = Result.isFailure(result) && isCommandMissingCause(result.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "lume CLI is not installed or not on PATH. Set Executable path."
        : "Failed to run lume --version.",
    });
  }
  const output = result.success.value;
  return snapshot(settings, checkedAt, {
    installed: true,
    version: parseCliVersionResult(output),
    status: output.code === 0 ? "ready" : "error",
    auth: { status: "unknown" },
    message:
      output.code === 0
        ? "Uses your existing lume login. T3 Code cannot confirm sign-in or enforce tool approvals."
        : "lume CLI is installed but failed to run.",
  });
});
