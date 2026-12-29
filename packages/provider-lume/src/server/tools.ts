import type { ToolPart } from "@repo/transcript";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Predicate from "effect/Predicate";

import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { lumeShellCommand, lumeToolOutput } from "./projection.ts";

/** The fields every tool row shares: its identity, status, title and times. */
export type LumeToolItemFields = Omit<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "type" | "toolName" | "input" | "output" | "outputOmitted" | "viewedImagePath"
>;

type ToolItem = (
  part: ToolPart,
  fields: LumeToolItemFields,
  output: string | undefined,
) => OrchestrationV2TurnItem | undefined;

const fieldsOf = (value: unknown) =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Splits between the places one edit changes; they are not adjacent lines of the file. */
const EDIT_GAP = "\n…\n";

/**
 * An edit's replacements as lume's `edit` reads them: its `edits`, or a top-level
 * `oldText`/`newText` pair some models send.
 */
function editReplacements(input: Record<string, unknown>) {
  const entries = Array.isArray(input["edits"]) ? input["edits"] : [input];
  return entries.flatMap((entry) => {
    const oldText = textOf(fieldsOf(entry)?.["oldText"]);
    const newText = textOf(fieldsOf(entry)?.["newText"]);
    return oldText === undefined || newText === undefined ? [] : [{ oldText, newText }];
  });
}

/** A file row: the path, what the call recorded of the change, and a failed call's reason. */
function fileChange(
  fields: LumeToolItemFields,
  output: string | undefined,
  fileName: string,
  recorded: { readonly oldStr?: string; readonly newStr?: string },
): OrchestrationV2TurnItem {
  return {
    ...fields,
    type: "file_change",
    fileName,
    ...recorded,
    // A failed change's diffStr carries the reason, as the work log reads it.
    ...(fields.status === "failed" && output !== undefined ? { diffStr: output } : {}),
  };
}

/** The path a file tool names, once it has arrived in a streaming input. */
const pathOf = (input: Record<string, unknown> | undefined) => {
  const path = textOf(input?.["path"])?.trim();
  return path === undefined || path === "" ? undefined : path;
};

/**
 * T3 rows for lume's built-in tools, by tool name and input. lume computes richer tool facts
 * (`ToolFactsOf`) for its own frontends but does not send them to remote clients; this table
 * stands in until it does. A tool it does not name, or an input it cannot read, is a generic row.
 */
const LUME_TOOL_ITEMS: Readonly<Record<string, ToolItem>> = {
  bash: (part, fields, output) => ({
    ...fields,
    type: "command_execution",
    input: lumeShellCommand(part.input),
    ...(output === undefined ? {} : { output }),
  }),
  edit: (part, fields, output) => {
    const input = fieldsOf(part.input);
    const path = pathOf(input);
    if (input === undefined || path === undefined) return undefined;
    const replacements = editReplacements(input);
    return fileChange(
      fields,
      output,
      path,
      replacements.length === 0
        ? {}
        : {
            oldStr: replacements.map(({ oldText }) => oldText).join(EDIT_GAP),
            newStr: replacements.map(({ newText }) => newText).join(EDIT_GAP),
          },
    );
  },
  write: (part, fields, output) => {
    const input = fieldsOf(part.input);
    const path = pathOf(input);
    if (path === undefined) return undefined;
    const content = textOf(input?.["content"]);
    return fileChange(fields, output, path, content === undefined ? {} : { newStr: content });
  },
  // lume's MCP gateway: `{ tool: "server/tool", args }`, shown as that server's tool.
  call_mcp: (part, fields, output) => {
    const input = fieldsOf(part.input);
    const qualified = textOf(input?.["tool"]) ?? "";
    const slash = qualified.indexOf("/");
    if (slash <= 0 || slash === qualified.length - 1) return undefined;
    const server = qualified.slice(0, slash);
    const tool = qualified.slice(slash + 1);
    return {
      ...fields,
      title: null,
      ...mcpToolPresentation({ serverName: server, toolName: tool }),
      type: "dynamic_tool",
      toolName: `${server}.${tool}`,
      input: input?.["args"] ?? {},
      ...(output === undefined ? {} : { output }),
    };
  },
};

/** The T3 row for a lume tool Call. */
export function lumeToolItem(part: ToolPart, fields: LumeToolItemFields): OrchestrationV2TurnItem {
  const name = part.tool ?? "tool";
  const output = lumeToolOutput(part);
  const item = Object.hasOwn(LUME_TOOL_ITEMS, name)
    ? LUME_TOOL_ITEMS[name]!(part, fields, output)
    : undefined;
  return (
    item ?? {
      ...fields,
      type: "dynamic_tool",
      ...mcpToolPresentation({ toolName: name }),
      toolName: name,
      input: part.input ?? {},
      ...(output === undefined ? {} : { output }),
    }
  );
}
