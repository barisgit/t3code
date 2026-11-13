import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { lumeLaunchDocument, lumeMcpInputs } from "./launch.ts";

describe("lume launch document", () => {
  it("declares a resume only for a known Session and trust only when set", () => {
    const resume = { sessionId: "s1", familyRootSessionId: "r1" };
    expect(
      lumeLaunchDocument({ cwd: "/w", environment: {}, trustWorkspace: false, resume }),
    ).toMatchObject({
      v: 1,
      headless: true,
      launch: { session: { type: "resume", sessionId: "s1", fork: false } },
    });
    expect(
      lumeLaunchDocument({ cwd: "/w", environment: {}, trustWorkspace: true, resume: undefined }),
    ).toMatchObject({ launch: { trustWorkspace: true } });
  });
});

describe("lume MCP inputs", () => {
  it("passes T3's thread MCP server as an HTTP input with its bearer header", () => {
    const inputs = lumeMcpInputs({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      providerSessionId: "credential",
      providerInstanceId: ProviderInstanceId.make("lume"),
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer token",
      browserToolsAvailable: false,
    });
    expect(inputs).toEqual({
      mcp: [
        {
          id: "t3-code",
          transport: "http",
          url: "http://127.0.0.1:3773/mcp",
          headers: { Authorization: "Bearer token" },
        },
      ],
    });
  });
});
