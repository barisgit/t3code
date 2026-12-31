import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Predicate from "effect/Predicate";

/**
 * The user's MCP servers and T3's own as the Session's client servers. lume holds them in memory
 * for the Session's worker, so every new Client supplies them again; they carry credentials, so
 * keep them out of logs.
 */
export const lumeClientServers = (config: McpProviderSessionConfig) => ({
  servers: {
    ...Object.fromEntries(
      (config.tools?.servers ?? []).map(({ name, transport }) => [
        name,
        transport.type === "stdio"
          ? {
              transport: "stdio",
              command: transport.command,
              args: [...transport.args],
              env: mcpServerVariableRecord(transport.env),
            }
          : {
              transport: "http",
              url: transport.url,
              headers: mcpServerVariableRecord(transport.headers),
            },
      ]),
    ),
    "t3-code": {
      transport: "http",
      url: config.endpoint,
      headers: { Authorization: config.authorizationHeader },
    },
  },
});

/** What tells one offer from another; it holds credentials and is only compared. */
export const offerKey = (sessionId: string, offer: ReturnType<typeof lumeClientServers>) =>
  JSON.stringify([sessionId, offer]);

/** Why lume left a server out, by what its reason says. */
const REFUSALS = [
  ["The host configures a server with this id", "lume's own settings already use this name"],
  ["Another client supplies this id", "another lume client uses this name for a different server"],
  [
    "It holds an env:// or file:// reference",
    "lume does not take env:// or file:// values from T3 Code",
  ],
  [
    "Expected HTTPS or loopback HTTP",
    "lume does not send headers over plain HTTP to another machine",
  ],
  ["Its id is not valid", "lume does not accept this name"],
] as const;

/** Text of T3's own: lume's reason can repeat an exception, and with it a credential. */
const refusalText = (reason: string) =>
  REFUSALS.find(([said]) => reason.includes(said))?.[1] ?? "lume could not use its configuration";

const skipped = (servers: ReadonlyArray<string>, why = "") =>
  `MCP server${servers.length === 1 ? "" : "s"} skipped: ${servers.join(", ")}.${why && ` ${why}`}`;

/** What the thread shows for the servers a `clientServers` answer leaves out, if any. */
export const leftOutNotice = (answer: unknown): string | undefined => {
  const servers = Predicate.hasProperty(answer, "servers") ? answer.servers : undefined;
  const leftOut = (Array.isArray(servers) ? servers : []).flatMap((server: unknown) =>
    Predicate.hasProperty(server, "id") &&
    Predicate.hasProperty(server, "reason") &&
    typeof server.reason === "string"
      ? [{ name: String(server.id), reason: refusalText(server.reason) }]
      : [],
  );
  const [first, ...others] = leftOut;
  if (first === undefined) return undefined;
  return others.length === 0
    ? skipped([first.name], `${first.reason[0]!.toUpperCase()}${first.reason.slice(1)}.`)
    : skipped(leftOut.map(({ name, reason }) => `${name} (${reason})`));
};

/** What the thread shows when lume took none of the offer. */
export const notTakenNotice = ({ servers }: ReturnType<typeof lumeClientServers>) =>
  skipped(
    Object.keys(servers),
    "Lume did not take T3 Code's MCP servers. T3 Code offers them again with your next message.",
  );
