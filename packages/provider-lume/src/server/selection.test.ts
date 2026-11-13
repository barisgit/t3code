import { describe, expect, it } from "@effect/vitest";
import type { SessionChoice, SessionModelsResult, SessionRoleChoice } from "@repo/protocol";
import * as Effect from "effect/Effect";

import { captureInitialSelection, restoreInitialSelection } from "./initialSelection.ts";
import { parseLumeModelSlug } from "./selection.ts";

const models = (input: Partial<SessionModelsResult>): SessionModelsResult => ({
  current: "openrouter/a",
  choices: [],
  ...input,
});

describe("lume selection", () => {
  it("reads picker slugs as Default, a preset/role pair or a model", () => {
    expect(parseLumeModelSlug("default")).toEqual({ kind: "default" });
    expect(parseLumeModelSlug("role:team/reviewer")).toEqual({
      kind: "role",
      preset: "team",
      role: "reviewer",
    });
    expect(parseLumeModelSlug("role:broken")).toEqual({ kind: "model", model: "role:broken" });
  });

  it("captures the current pair, a model override and the thinking level", () => {
    const roles: ReadonlyArray<SessionRoleChoice> = [
      { preset: "default", role: "main", model: "openrouter/a", current: true },
    ];
    expect(
      captureInitialSelection(models({ roles, thinking: { levels: ["low"], current: "low" } })),
    ).toEqual({ role: { preset: "default", role: "main" }, thinking: "low" });
    expect(captureInitialSelection(models({ current: "openrouter/b", roles }))).toEqual({
      role: { preset: "default", role: "main" },
      model: "openrouter/b",
    });
  });

  it.effect("restores choice by choice and fails when nothing was captured", () =>
    Effect.gen(function* () {
      const chosen: Array<SessionChoice> = [];
      const choose = (choice: SessionChoice) => Effect.sync(() => chosen.push(choice));
      yield* restoreInitialSelection(
        { role: { preset: "default", role: "main" }, model: "openrouter/b", thinking: "low" },
        choose,
        (detail) => detail,
      );
      expect(chosen).toEqual([
        { kind: "role", preset: "default", role: "main" },
        { kind: "model", model: "openrouter/b" },
        { kind: "thinking", level: "low" },
      ]);
      const failure = yield* Effect.flip(
        restoreInitialSelection({ thinking: "low" }, choose, (detail) => detail),
      );
      expect(failure).toContain("no initial preset, role or model");
    }),
  );
});
