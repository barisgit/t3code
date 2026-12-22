import { assert, describe, it } from "@effect/vitest";
import type { Json } from "@repo/data";
import type { ToolPart } from "@repo/transcript";
import * as DateTime from "effect/DateTime";

import { type LumeToolItemFields, lumeToolItem } from "./tools.ts";

const FIELDS = {
  id: "item-1",
  threadId: "thread-1",
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: "tool",
  startedAt: DateTime.makeUnsafe(0),
  updatedAt: DateTime.makeUnsafe(0),
  completedAt: null,
} as unknown as LumeToolItemFields;

const call = (tool: string, input: Json, settled: Partial<ToolPart> = {}): ToolPart => ({
  kind: "tool",
  id: "t1",
  tool,
  status: "done",
  input,
  ...settled,
});

describe("lume tool rows", () => {
  it("shows an edit as a file change with each replacement before and after", () => {
    const item = lumeToolItem(
      call("edit", {
        path: "notes.md",
        edits: [
          { oldText: "Draft.", newText: "Ready." },
          { oldText: "Owner: tbd", newText: "Owner: Blaz" },
        ],
      }),
      FIELDS,
    );
    assert.deepInclude(item, {
      type: "file_change",
      fileName: "notes.md",
      oldStr: "Draft.\n…\nOwner: tbd",
      newStr: "Ready.\n…\nOwner: Blaz",
    });
  });

  it("shows a write as a file change with the content written", () => {
    const item = lumeToolItem(call("write", { path: "a.txt", content: "hello\n" }), FIELDS);
    assert.deepInclude(item, { type: "file_change", fileName: "a.txt", newStr: "hello\n" });
  });

  it("keeps a failed edit's reason where the work log reads it", () => {
    const item = lumeToolItem(
      call(
        "edit",
        { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] },
        { status: "failed", failure: { kind: "tool", message: "No match.", retryable: false } },
      ),
      { ...FIELDS, status: "failed" },
    );
    assert.deepInclude(item, { type: "file_change", diffStr: "No match." });
  });

  it("shows an MCP gateway call as the named server's tool", () => {
    const t3 = lumeToolItem(
      call("call_mcp", { tool: "t3-code/orchestrator_capabilities", args: { a: 1 } }),
      FIELDS,
    );
    assert.deepInclude(t3, {
      type: "dynamic_tool",
      toolName: "t3-code.orchestrator_capabilities",
      input: { a: 1 },
      title: null,
    });
    const other = lumeToolItem(call("call_mcp", { tool: "docs/search_pages" }), FIELDS);
    assert.deepInclude(other, { toolName: "docs.search_pages", title: "search pages", input: {} });
    assert.equal(other.toolSource?.key, "mcp:docs");
  });

  it("keeps unknown tools and unreadable inputs generic", () => {
    assert.deepInclude(lumeToolItem(call("grep", { pattern: "x" }), FIELDS), {
      type: "dynamic_tool",
      toolName: "grep",
    });
    assert.deepInclude(lumeToolItem(call("edit", { edits: [] }), FIELDS), {
      type: "dynamic_tool",
      toolName: "edit",
    });
    assert.deepInclude(lumeToolItem(call("call_mcp", { tool: "nosep" }), FIELDS), {
      type: "dynamic_tool",
      toolName: "call_mcp",
    });
  });
});
