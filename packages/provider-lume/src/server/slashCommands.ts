import type { ConnectedClient } from "@repo/session-client";
import { RemoteError } from "@repo/wire";
import type { ServerProviderSlashCommand } from "@t3tools/contracts/server";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";

// lume's own terminal client names these commands the same way: `/compact [focus]`, and
// `/skill:<name> [arguments]` over the host's `skill.list` action.

const SKILL_LIST = "skill.list";
const SKILL_COMMAND = /^\/skill:(\S+)(?:\s+([\s\S]*))?$/u;
const COMPACT_COMMAND = /^\/compact(?:\s+([\s\S]*))?$/iu;

/**
 * The names of the skills lume lists: those `session`'s role selects, its project's included, or
 * the user skills plus any project skills in `folder` without a Session.
 */
export async function readLumeSkills(
  client: Pick<ConnectedClient, "actions">,
  session?: string,
  folder?: string,
): Promise<ReadonlyArray<string>> {
  const rows = await client.actions.run(
    SKILL_LIST,
    folder === undefined ? {} : { checkout: { folder } },
    session === undefined ? {} : { session },
  ).result;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) =>
    typeof row === "object" && row !== null && "name" in row && typeof row.name === "string"
      ? [row.name]
      : [],
  );
}

export async function readProjectSkills(
  client: ConnectedClient,
  cwd: string,
  user?: readonly string[],
) {
  try {
    return await readLumeSkills(client, undefined, cwd);
  } catch (error) {
    // Actions use "invalid" for both schema and execution failures. Only the old schema rejects this key.
    if (
      error instanceof RemoteError &&
      error.code === "invalid" &&
      error.message === `skill.list's input: Unrecognized key: "checkout"`
    )
      return user ?? readLumeSkills(client);
    throw error;
  }
}

export const lumeSlashCommands = (
  skills: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderSlashCommand> => [
  { ...COMPACT_SLASH_COMMAND, input: { hint: "[what to keep in view]" } },
  ...skills.map((name) => ({
    name: `skill:${name}`,
    description: "Skill",
    input: { hint: "[arguments]" },
  })),
];

/** The skill a message invokes, when it is a `/skill:<name>` command. */
export function lumeSkillCommand(text: string) {
  const match = SKILL_COMMAND.exec(text.trim());
  return match === null ? undefined : { name: match[1]!, args: match[2]?.trim() ?? "" };
}

/** What the agent reads for a skill command. Its own skills list gives the file's path. */
export const lumeSkillContext = (name: string) =>
  `Use skill ${name}. Read its instructions with the read tool at the path your skills list gives.`;

/** The same with the command's arguments, in place of the command. */
export const lumeSkillPrompt = ({ name, args }: { readonly name: string; readonly args: string }) =>
  `${lumeSkillContext(name)}${args === "" ? "" : `\n\n${args}`}`;

/** The focus a `/compact` message gives, "" for none; undefined for any other message. */
export function lumeCompactFocus(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): string | undefined {
  if (message.attachments.length > 0) return undefined;
  const match = COMPACT_COMMAND.exec(message.text.trim());
  return match === null ? undefined : (match[1]?.trim() ?? "");
}
