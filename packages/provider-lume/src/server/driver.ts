import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { LumeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { lumeInstanceEnvironment } from "./environment.ts";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { type LumeAdapterV2DriverEnv, makeLumeAdapterV2 } from "./adapter.ts";
import type { LumeCatalog } from "./selection.ts";
import { lumeSlashCommands } from "./slashCommands.ts";
import {
  buildInitialLumeProviderSnapshot,
  checkLumeProviderStatus,
  lumeSnapshotModels,
} from "./status.ts";
import { lumeUsageReader, type LumeUsageReaderEnv } from "./usage.ts";

const DRIVER_KIND = ProviderDriverKind.make("lume");
const decodeLumeSettings = Schema.decodeSync(LumeSettings);
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Lume does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type LumeDriverEnv =
  | LumeAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | ProviderHost.ProviderHost;

export const LumeDriver: ProviderDriver<LumeSettings, LumeDriverEnv, LumeUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "lume",
    supportsMultipleInstances: true,
  },
  configSchema: LumeSettings,
  defaultConfig: (): LumeSettings => decodeLumeSettings({}),
  usage: lumeUsageReader,
  create: Effect.fn("LumeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* SecureRandom.SecureRandom;
    const processEnv = yield* lumeInstanceEnvironment(environment, yield* HostProcess.Environment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies LumeSettings;
    const catalog = yield* SubscriptionRef.make<LumeCatalog | undefined>(undefined);
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const orchestrationAdapter = yield* makeLumeAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnv,
      catalog,
      continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Lume orchestration adapter.",
            cause,
          }),
      ),
    );

    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<LumeSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialLumeProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkLumeProviderStatus(effectiveConfig, processEnv).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
      ),
      // Replay the latest catalogue even if the adapter finished warming up before the probe.
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot, signalEnriched }) =>
        SubscriptionRef.changes(catalog).pipe(
          Stream.switchMap((read) =>
            orchestrationAdapter.usageAccounts.pipe(
              Stream.map((usageLimitAccounts) => ({
                ...snapshot,
                models: lumeSnapshotModels(settings.provider, read),
                slashCommands: lumeSlashCommands(read?.skills ?? []),
                usageLimitAccounts,
              })),
            ),
          ),
          Stream.runForEach((next) => publishSnapshot(next).pipe(Effect.andThen(signalEnriched))),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Lume snapshot.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        enabled
          ? orchestrationAdapter.skillsForCwd(cwd).pipe(
              Effect.timeout("20 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail: "Failed to read Lume project skills.",
                    cause,
                  }),
              ),
              Effect.flatMap((skills) =>
                snapshot.getSnapshot.pipe(
                  Effect.map((provider) => ({
                    ...provider,
                    slashCommands: lumeSlashCommands(skills),
                  })),
                ),
              ),
            )
          : snapshot.getSnapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
