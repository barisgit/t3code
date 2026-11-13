import type { RuntimeMode } from "@t3tools/contracts";
import type { LumeSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as EffectAcpErrors from "effect-acp/errors";
import type { AcpAdapterV2RuntimeInput } from "@t3tools/provider-acp/server/adapter";

export function lumePolicyIsSupported(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
}): boolean {
  return (
    policy.runtimeMode === "full-access" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined &&
    (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access")
  );
}

export function buildLumeAcpSpawnInput(
  settings: LumeSettings,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: settings.commandPath || "lu",
    args: ["acp", ...settings.commandArgs],
    cwd,
    env: environment,
    extendEnv: false,
  };
}

export const makeLumeAcpRuntime = Effect.fn("LumeAcpSupport.makeLumeAcpRuntime")(function* (
  settings: LumeSettings,
  environment: NodeJS.ProcessEnv,
  input: AcpAdapterV2RuntimeInput,
) {
  const { runtimePolicy, processEnvironment, ...runtimeOptions } = input;
  if (!lumePolicyIsSupported(runtimePolicy)) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      "lume does not request client permissions. Select Full access without approval or sandbox overrides, or use another provider.",
    );
  }
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildLumeAcpSpawnInput(settings, input.cwd, { ...environment, ...processEnvironment }),
      ownDescendantProcessGroups: false,
    }),
  ).pipe(
    // The detached lume host belongs to all its clients, not this ACP attachment.
    Effect.provideService(AgentScope, AgentScope.defaultValue()),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
