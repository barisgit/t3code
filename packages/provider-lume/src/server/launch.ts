import type { ClientRoute } from "@repo/client";
import type { JsonValue } from "@repo/protocol";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";

import type { LumeSettings } from "../settings.ts";
import type { LumeBridgeCommand } from "./bridge.ts";

/** A lume Session T3 resumes: the host Session and the family route it attaches on. */
export interface LumeSessionRef {
  readonly sessionId: string;
  readonly familyRootSessionId: string;
}

/**
 * The product's version 1 launch document. It is headless because T3 answers form questions
 * through attention items; it never preloads tokens, and model readiness is checked on ensure.
 * It carries the environment, so it must stay out of logs.
 */
export function lumeLaunchDocument(input: {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly trustWorkspace: boolean;
  readonly resume: LumeSessionRef | undefined;
}): JsonValue {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.environment)) {
    if (value !== undefined) environment[name] = value;
  }
  return {
    v: 1,
    cwd: input.cwd,
    environment,
    headless: true,
    requireModel: false,
    preloadTokens: false,
    checkChoices: true,
    launch: {
      ...(input.trustWorkspace ? { trustWorkspace: true } : {}),
      ...(input.resume === undefined
        ? {}
        : { session: { type: "resume", sessionId: input.resume.sessionId, fork: false } }),
    },
  };
}

/** Every route runs the same configured command; a Session route names its family. */
export function lumeBridgeCommand(input: {
  readonly settings: LumeSettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly route: ClientRoute;
}): LumeBridgeCommand {
  return {
    command: input.settings.commandPath || "lu",
    args: [
      ...input.settings.commandArgs,
      "protocol",
      ...(input.route.type === "session"
        ? ["--session", input.route.sessionId, "--family-root", input.route.familyRootSessionId]
        : []),
    ],
    cwd: input.cwd,
    env: input.environment,
  };
}

/**
 * T3's thread MCP server as lume's per-Session extension inputs. lume keeps them only while
 * attached, so every attach supplies them; the header carries a bearer token, so keep it out of logs.
 */
export function lumeMcpInputs(config: McpProviderSessionConfig) {
  return {
    mcp: [
      {
        id: "t3-code",
        transport: "http",
        url: config.endpoint,
        headers: { Authorization: config.authorizationHeader },
      },
    ],
  };
}
