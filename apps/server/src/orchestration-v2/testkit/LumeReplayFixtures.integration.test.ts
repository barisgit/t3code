import { describe } from "@effect/vitest";

import { LumeOrchestratorReplayHarness } from "../Adapters/LumeAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Lume replay fixtures", () => {
  itRunsReplayFixtures("lume", (input) =>
    runReplayFixture({ ...input, harness: LumeOrchestratorReplayHarness }),
  );
});
