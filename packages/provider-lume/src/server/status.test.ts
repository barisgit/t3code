import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { LumeSettings } from "../settings.ts";
import { checkLumeProviderStatus } from "./status.ts";

const decode = Schema.decodeUnknownSync(LumeSettings);

describe("lume availability probe", () => {
  it.live(
    "runs only --version, honors environment overrides, and does not invent authentication",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lume-status-" });
        const commandPath = writeFakeCli({
          directory,
          name: "lu",
          source: `
      if (JSON.stringify(process.argv.slice(2)) !== '["--version"]' || process.env.LUME_TEST !== "configured") process.exit(1);
      console.log("lu 0.0.0");
    `,
        });
        const status = yield* checkLumeProviderStatus(
          decode({ enabled: true, commandPath, commandArgs: ["--no-config"] }),
          { ...process.env, LUME_TEST: "configured" },
        );
        expect(status.installed).toBe(true);
        expect(status.status).toBe("ready");
        expect(status.version).toBe("0.0.0");
        expect(status.auth.status).toBe("unknown");
        expect(status.supportedRuntimeModes).toEqual(["full-access"]);
        expect(status.showInteractionModeToggle).toBe(false);
        expect(status.slashCommands.map(({ name }) => name)).toEqual(["compact"]);
        const disabled = yield* checkLumeProviderStatus(decode({ commandPath: "/missing/lu" }), {});
        expect(disabled.installed).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
