import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { lumeInstanceEnvironment } from "./environment.ts";

describe("lume instance environment", () => {
  it.effect("filters inherited built-in model keys and keeps keys the instance configures", () =>
    Effect.gen(function* () {
      const base = {
        PATH: "/bin",
        OPENAI_API_KEY: "ambient",
        ANTHROPIC_API_KEY: "ambient",
        CUSTOM: "old",
      };
      expect(
        yield* lumeInstanceEnvironment(
          [
            { name: "OPENAI_API_KEY", value: "configured", sensitive: true },
            { name: "CUSTOM", value: "new", sensitive: false },
          ],
          base,
        ),
      ).toEqual({ PATH: "/bin", OPENAI_API_KEY: "configured", CUSTOM: "new" });
      expect(base.ANTHROPIC_API_KEY).toBe("ambient");
      expect(yield* lumeInstanceEnvironment(undefined, base)).toEqual({
        PATH: "/bin",
        CUSTOM: "old",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/test"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );
});
