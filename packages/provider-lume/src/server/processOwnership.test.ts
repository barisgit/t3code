import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { LumeSettings } from "../settings.ts";
import { makeLumeAcpRuntime } from "./acpSupport.ts";

const decode = Schema.decodeUnknownSync(LumeSettings);

describe("lume process ownership", () => {
  it.live("never places the shared host inside the attachment's agent scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lume-process-" });
      const commandPath = writeFakeCli({
        directory,
        name: "lu",
        source: "process.stdin.resume();",
      });
      yield* makeLumeAcpRuntime(decode({ commandPath }), process.env, {
        cwd: directory,
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: directory },
        mcpServers: [],
        clientCapabilities: {},
        clientInfo: { name: "ownership-test", version: "0.0.0" },
        protocolLogging: {},
        onTermination: () => Effect.void,
      }).pipe(
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: () => Effect.die("The shared lume host would be owned by the ACP attachment"),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
