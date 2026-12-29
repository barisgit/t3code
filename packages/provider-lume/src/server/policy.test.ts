import { describe, expect, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ProviderSession } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderAdapter,
  ProviderAdapterSessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Result from "effect/Result";
import { LumeProviderCapabilitiesV2 } from "./adapter.ts";
import { enforceLumePolicy, lumePolicyIsSupported } from "./policy.ts";

const instanceId = ProviderInstanceId.make("lume");
const driver = ProviderDriverKind.make("lume");
const providerSessionId = ProviderSessionId.make("session");
const threadId = ThreadId.make("thread");
const selection = { instanceId, model: "default" };
const fullAccess = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/work",
} as const;

const decodeSession = Schema.decodeUnknownSync(OrchestrationV2ProviderSession);

function fixture() {
  const unreachable = () => Effect.die("A restrictive operation reached the lume adapter");
  let current = decodeSession({
    id: providerSessionId,
    driver,
    providerInstanceId: instanceId,
    status: "ready",
    cwd: "/work",
    model: null,
    capabilities: LumeProviderCapabilitiesV2,
    createdAt: DateTime.makeUnsafe(0),
    updatedAt: DateTime.makeUnsafe(0),
    lastError: null,
  });
  const runtime: ProviderAdapterSessionRuntime = {
    instanceId,
    driver,
    providerSessionId,
    get providerSession() {
      return current;
    },
    events: Stream.empty,
    ensureThread: unreachable,
    resumeThread: unreachable,
    startTurn: unreachable,
    compactThread: unreachable,
    steerTurn: unreachable,
    interruptTurn: unreachable,
    respondToRuntimeRequest: unreachable,
    readThreadSnapshot: unreachable,
    rollbackThread: unreachable,
    forkThread: unreachable,
  };
  const adapter: ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(LumeProviderCapabilitiesV2),
    planSelectionTransition: unreachable,
    openSession: () => Effect.succeed(runtime),
  };
  return {
    adapter: enforceLumePolicy(adapter),
    update: () => {
      current = { ...current, status: "running" };
    },
  };
}

describe("lume policy rejection", () => {
  it("accepts only full access without approval or sandbox overrides", () => {
    expect(lumePolicyIsSupported({ runtimeMode: "full-access" })).toBe(true);
    for (const policy of [
      { runtimeMode: "approval-required" },
      { runtimeMode: "auto" },
      { runtimeMode: "full-access", sandboxPolicy: {} },
      { runtimeMode: "full-access", approvalPolicy: {} },
      { runtimeMode: "full-access", maxRuntimeMode: "approval-required" },
    ] as const)
      expect(lumePolicyIsSupported(policy)).toBe(false);
  });

  it.effect(
    "rejects a restrictive policy on an already-open session and preserves live state",
    () =>
      Effect.gen(function* () {
        const { adapter, update } = fixture();
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId,
          modelSelection: selection,
          runtimePolicy: fullAccess,
        });
        update();
        expect(runtime.providerSession.status).toBe("running");
        const result = yield* runtime
          .ensureThread({
            threadId,
            modelSelection: selection,
            runtimePolicy: { ...fullAccess, runtimeMode: "approval-required" },
          })
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure._tag).toBe("ProviderAdapterProtocolError");
          expect(result.failure.message).toContain("cannot enforce");
        }
        const initial = yield* adapter
          .openSession({
            threadId,
            providerSessionId,
            modelSelection: selection,
            runtimePolicy: { ...fullAccess, sandboxPolicy: {} },
          })
          .pipe(Effect.result);
        expect(Result.isFailure(initial)).toBe(true);
      }).pipe(Effect.scoped),
  );
});
