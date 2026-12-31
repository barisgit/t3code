import { assert, describe, it } from "@effect/vitest";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

import { separatedPrompt } from "./restartSteerPrompt.ts";

const quote = (text: string) =>
  serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
  } satisfies AssistantCitation);
const user = (text: string) => ({ text, createdBy: "user", creationSource: "web" }) as const;
const agent = (text: string) =>
  ({
    text,
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("sender"),
  }) as const;

describe("a prompt with T3 Code's context beside it", () => {
  it("names the sender of a lone message in the context", () => {
    const { prompt, context } = separatedPrompt([agent("Build it")]);
    assert.equal(prompt, "Build it");
    assert.match(context, /^\[T3 Code: the agent in T3 thread "sender" sent this message/);
  });

  it("tells joined messages and their quotes apart", () => {
    const { prompt, context } = separatedPrompt([
      agent(`Why ${quote("first")}?`),
      user(`And ${quote("second")}?`),
    ]);
    assert.match(
      prompt,
      /^\[T3 Code: .*\]\n\nWhy \[assistant-quote-1\]\?\n\nUser message:\nAnd \[assistant-quote-2\]\?$/,
    );
    assert.match(context, /"assistant-quote-1"[^]*"first"[^]*"assistant-quote-2"[^]*"second"/);
    assert.notInclude(context, "T3 Code:");
  });
});
