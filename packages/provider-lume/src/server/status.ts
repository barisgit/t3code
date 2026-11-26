import { ProviderDriverKind } from "@t3tools/contracts";
import type { LumeSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { ChildProcess } from "effect/process";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import { LUME_DEFAULT_MODEL } from "./turnRunner.ts";

const NO_OPTIONS = createModelCapabilities({ optionDescriptors: [] });

/**
 * Default, which keeps the model the Session runs, then the custom models T3 sends with a prompt.
 * lume's own models, presets and roles are not listed until selection is ported.
 */
const lumeSnapshotModels = (settings: LumeSettings) =>
  providerModelsFromSettings(
    [
      {
        slug: LUME_DEFAULT_MODEL,
        name: "lume default",
        isCustom: false,
        isDefault: true,
        capabilities: NO_OPTIONS,
      },
    ],
    settings.customModels,
    NO_OPTIONS,
  );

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
    models: lumeSnapshotModels(settings),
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
