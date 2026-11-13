import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AcpErrors from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";
import { makeLumeModelSelection } from "./modelSelection.ts";

const modelOption = (currentValue: string, values = ["preset:initial", "other"]) => ({
  id: "model",
  name: "Model",
  category: "model",
  type: "select" as const,
  currentValue,
  options: [
    { groupId: "models", name: "Models", options: values.map((value) => ({ value, name: value })) },
  ],
});

function setup(initial = "preset:initial", apply = makeLumeModelSelection()) {
  let options: ReadonlyArray<AcpSchema.SessionConfigOption> = [modelOption(initial)];
  let refusal: string | undefined;
  let ignoreWrite = false;
  const writes: string[] = [];
  const runtime = {
    getConfigOptions: Effect.sync(() => options),
    setConfigOption: (_id: string, value: string | boolean) =>
      Effect.gen(function* () {
        if (refusal) return yield* AcpErrors.AcpRequestError.invalidParams(refusal);
        writes.push(String(value));
        if (!ignoreWrite) options = [modelOption(String(value))];
        return { configOptions: options };
      }),
  };
  const select = (model: string, sessionId = "session") =>
    apply({
      runtime,
      sessionId,
      initialOptions: options,
      model,
    });
  return {
    select,
    writes,
    setOptions: (next: typeof options) => {
      options = next;
    },
    refuse: (reason: string) => {
      refusal = reason;
    },
    ignoreWrites: () => {
      ignoreWrite = true;
    },
  };
}

describe("lume initial model selection", () => {
  it.effect(
    "restores the initial opaque preset/role selection rather than the most recent model",
    () =>
      Effect.gen(function* () {
        const state = setup();
        yield* state.select("other");
        yield* state.select("default");
        yield* state.select("other");
        yield* state.select("default");
        expect(state.writes).toEqual(["other", "preset:initial", "other", "preset:initial"]);
      }),
  );

  it.effect("captures the model in force when a resumed session is loaded", () =>
    Effect.gen(function* () {
      const apply = makeLumeModelSelection();
      const previous = setup("preset:initial", apply);
      yield* previous.select("other");
      const state = setup("other", apply);
      yield* state.select("preset:initial");
      yield* state.select("default");
      expect(state.writes).toEqual(["preset:initial", "other"]);
    }),
  );

  it.effect("rejects a successful response that silently keeps the current selection", () =>
    Effect.gen(function* () {
      const state = setup();
      yield* state.select("other");
      state.ignoreWrites();
      const error = yield* state.select("default").pipe(Effect.flip);
      expect(error.message).toContain("did not apply");
    }),
  );

  it.effect("fails explicitly for a missing option, removed choice, or provider refusal", () =>
    Effect.gen(function* () {
      for (const failure of ["initial-missing", "missing", "removed", "refused"] as const) {
        const state = setup();
        if (failure === "initial-missing") state.setOptions([]);
        else yield* state.select("other");
        if (failure === "missing") state.setOptions([]);
        if (failure === "removed") state.setOptions([modelOption("other", ["other"])]);
        if (failure === "refused") state.refuse("lume refuses this selection");
        const result = yield* state.select("default").pipe(Effect.flip);
        expect(makeProviderFailure({ cause: result }).message).toBe(result.message);
        expect(result.message).toContain("Cannot restore lume's initial selection:");
        expect(result.message).toContain(
          failure === "initial-missing"
            ? "No model config option was reported"
            : failure === "missing"
              ? "not available"
              : failure === "removed"
                ? "no longer offers"
                : "lume refuses",
        );
        expect(state.writes).toEqual(failure === "initial-missing" ? [] : ["other"]);
      }
    }),
  );
});
