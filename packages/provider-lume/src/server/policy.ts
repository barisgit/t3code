import * as Effect from "effect/Effect";
import {
  ProviderAdapterProtocolError,
  type ProviderAdapterV2,
  type ProviderAdapterV2RuntimePolicy,
  type ProviderAdapterV2SessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { RuntimeMode } from "@t3tools/contracts";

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

const assertPolicy = (
  driver: ProviderAdapterV2["Service"]["driver"],
  policy: ProviderAdapterV2RuntimePolicy,
): Effect.Effect<void, ProviderAdapterProtocolError> =>
  lumePolicyIsSupported(policy)
    ? Effect.void
    : Effect.fail(
        new ProviderAdapterProtocolError({
          driver,
          detail:
            "lume cannot enforce client approvals or sandbox policies. Select Full access without policy overrides, or use another provider",
        }),
      );

// The shared adapter reuses live processes across policy changes; check every policy-bearing entry.
export function enforceLumePolicy(
  adapter: ProviderAdapterV2["Service"],
): ProviderAdapterV2["Service"] {
  return {
    ...adapter,
    openSession: (input) =>
      assertPolicy(adapter.driver, input.runtimePolicy).pipe(
        Effect.andThen(() => adapter.openSession(input)),
        Effect.map((runtime): ProviderAdapterV2SessionRuntime => {
          const compactThread = runtime.compactThread;
          return {
            ...runtime,
            get providerSession() {
              return runtime.providerSession;
            },
            ensureThread: (next) =>
              assertPolicy(adapter.driver, next.runtimePolicy).pipe(
                Effect.andThen(() => runtime.ensureThread(next)),
              ),
            startTurn: (next) =>
              assertPolicy(adapter.driver, next.runtimePolicy).pipe(
                Effect.andThen(() => runtime.startTurn(next)),
              ),
            resumeThread: (next) =>
              assertPolicy(adapter.driver, next.runtimePolicy ?? input.runtimePolicy).pipe(
                Effect.andThen(() => runtime.resumeThread(next)),
              ),
            forkThread: (next) =>
              assertPolicy(adapter.driver, next.runtimePolicy ?? input.runtimePolicy).pipe(
                Effect.andThen(() => runtime.forkThread(next)),
              ),
            ...(compactThread === undefined
              ? {}
              : {
                  compactThread: (next) =>
                    assertPolicy(adapter.driver, next.runtimePolicy).pipe(
                      Effect.andThen(() => compactThread(next)),
                    ),
                }),
          };
        }),
      ),
  };
}
