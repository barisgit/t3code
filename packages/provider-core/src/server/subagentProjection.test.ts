import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";

import { isUnsettledEndedSubagent } from "./subagentProjection.ts";

const child: Pick<OrchestrationV2Subagent, "origin" | "durable" | "nativeTaskRef" | "status"> = {
  origin: "provider_native",
  durable: true,
  nativeTaskRef: {
    driver: ProviderDriverKind.make("lume"),
    nativeId: "child-1",
    strength: "strong",
  },
  status: "completed",
};
const root = (status: "running" | "waiting" | "completed") =>
  ({ kind: "root_turn", status, parentNodeId: null }) as const;

describe("isUnsettledEndedSubagent", () => {
  it("finds an ended child whose thread still runs or waits", () => {
    assert.isTrue(isUnsettledEndedSubagent(child, [root("running")]));
    assert.isTrue(isUnsettledEndedSubagent(child, [root("waiting")]));
  });

  it("leaves settled, open and unreferenced children alone", () => {
    assert.isFalse(isUnsettledEndedSubagent(child, [root("completed")]));
    assert.isFalse(isUnsettledEndedSubagent({ ...child, status: "running" }, [root("running")]));
    assert.isFalse(isUnsettledEndedSubagent({ ...child, nativeTaskRef: null }, [root("running")]));
  });
});
