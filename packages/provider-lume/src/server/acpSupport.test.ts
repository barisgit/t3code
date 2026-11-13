import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { LumeSettings } from "../settings.ts";
import { buildLumeAcpSpawnInput, lumePolicyIsSupported } from "../testing.ts";

const decode = Schema.decodeUnknownSync(LumeSettings);

describe("Lume ACP launch", () => {
  it("adds acp before literal extra arguments without silently trusting workspaces", () => {
    expect(buildLumeAcpSpawnInput(decode({}), "/work", { PATH: "/bin" })).toEqual({
      command: "lu",
      args: ["acp"],
      cwd: "/work",
      env: { PATH: "/bin" },
      extendEnv: false,
    });
    expect(
      buildLumeAcpSpawnInput(
        decode({ commandPath: "/opt/lume cli", commandArgs: ["--trust-workspace"] }),
        "/work",
        { CUSTOM: "override" },
      ),
    ).toEqual({
      command: "/opt/lume cli",
      args: ["acp", "--trust-workspace"],
      cwd: "/work",
      env: { CUSTOM: "override" },
      extendEnv: false,
    });
  });

  it("refuses policies that lume cannot enforce", () => {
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
});
