import { ProviderDriverKind, type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { LumeSettings } from "../settings.ts";
import { makeLumeAcpRuntime } from "./acpSupport.ts";
import { enforceLumePolicy } from "./policy.ts";
import { lumeInstanceEnvironment } from "./environment.ts";
import { makeLumeModelSelection } from "./modelSelection.ts";

export const LUME_PROVIDER = ProviderDriverKind.make("lume");
const DEFAULT_LUME_SETTINGS = Schema.decodeSync(LumeSettings)({});

export const LumeProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: { ...AcpProviderCapabilitiesV2.sessions, supportsModelSwitchInSession: true },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canReadThreadSnapshot: true,
    canForkThread: true,
    canRollbackThread: false,
  },
  tools: { ...AcpProviderCapabilitiesV2.tools, supportsMcpTools: true },
  approvals: {
    ...AcpProviderCapabilitiesV2.approvals,
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
  },
  planning: {
    ...AcpProviderCapabilitiesV2.planning,
    emitsPlanUpdated: false,
    emitsTodoList: false,
  },
  checkpointing: {
    ...AcpProviderCapabilitiesV2.checkpointing,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  runtimePolicy: { enforcement: "native" },
} satisfies OrchestrationV2ProviderCapabilities;

interface LumeAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: LumeSettings;
  readonly makeRuntime?: AcpAdapterV2Flavor["makeRuntime"];
  readonly assertComplete?: AcpAdapterV2Flavor["assertComplete"];
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
}

// Future lume metadata belongs in this flavor, not in the shared ACP adapter.
function makeLumeAcpAdapterFlavor(options: LumeAdapterV2Options): AcpAdapterV2Flavor {
  const applyModel = makeLumeModelSelection();
  return {
    applyModelSelection: ({ runtime, startResult, modelSelection }) =>
      applyModel({
        runtime,
        sessionId: startResult.sessionId,
        initialOptions: startResult.sessionSetupResult.configOptions ?? [],
        model: modelSelection.model,
      }),
    driver: LUME_PROVIDER,
    runtimeHarness: "lume",
    capabilities: LumeProviderCapabilitiesV2,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
    makeRuntime:
      options.makeRuntime ??
      ((input) => makeLumeAcpRuntime(options.settings, options.environment, input)),
  };
}

export const makeLumeAdapterV2 = Effect.fn("makeLumeAdapterV2")(function* (
  options: LumeAdapterV2Options,
) {
  const adapter = yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeLumeAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
  });
  return enforceLumePolicy(adapter);
});

export type LumeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const LumeAdapterV2Driver: ProviderAdapterDriver<LumeSettings, LumeAdapterV2DriverEnv> = {
  driverKind: LUME_PROVIDER,
  configSchema: LumeSettings,
  defaultConfig: (): LumeSettings => DEFAULT_LUME_SETTINGS,
  create: Effect.fn("LumeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<LumeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeLumeAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* lumeInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: LUME_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: LUME_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Lume ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
