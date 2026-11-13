import { AcpModelSelectionError } from "@t3tools/provider-acp/server/adapter";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";
import type { AcpSessionRuntime } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Effect from "effect/Effect";
import * as AcpErrors from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";

type ModelRuntime = Pick<AcpSessionRuntime["Service"], "getConfigOptions" | "setConfigOption">;

export function makeLumeModelSelection() {
  const initialByRuntime = new WeakMap<
    ModelRuntime,
    Map<string, { id: string; value: string } | undefined>
  >();
  return Effect.fn("Lume.applyModelSelection")(
    function* (input: {
      readonly runtime: ModelRuntime;
      readonly sessionId: string;
      readonly initialOptions: ReadonlyArray<AcpSchema.SessionConfigOption>;
      readonly model: string;
    }) {
      let sessions = initialByRuntime.get(input.runtime);
      if (sessions === undefined) {
        sessions = new Map();
        initialByRuntime.set(input.runtime, sessions);
      }
      // Capture before the first T3 write; later selections must not redefine "default".
      if (!sessions.has(input.sessionId)) {
        const initial = findModelConfigOption(input.initialOptions);
        sessions.set(
          input.sessionId,
          initial?.type === "select" ? { id: initial.id, value: initial.currentValue } : undefined,
        );
      }
      const initial = sessions.get(input.sessionId);
      const restoring = input.model === "default";
      if (restoring && initial === undefined) {
        return yield* AcpErrors.AcpRequestError.invalidParams(
          "No model config option was reported when the session opened.",
        );
      }
      const options = yield* input.runtime.getConfigOptions;
      const option = findModelConfigOption(
        restoring ? options.filter((option) => option.id === initial?.id) : options,
      );
      const value = restoring ? initial?.value : input.model;
      if (option?.type !== "select" || value === undefined) {
        return yield* AcpErrors.AcpRequestError.invalidParams(
          "The lume model config option is not available; the selection cannot be applied.",
        );
      }
      if (!flattenSelectChoices(option.options).some((choice) => choice.value === value)) {
        return yield* AcpErrors.AcpRequestError.invalidParams(
          `The lume model config option no longer offers "${value}"; ${restoring ? "the initial selection cannot be restored" : "the selection cannot be applied"}.`,
        );
      }
      const response = yield* input.runtime.setConfigOption(option.id, value);
      const reported = response.configOptions.find((candidate) => candidate.id === option.id);
      if (reported?.type !== "select" || reported.currentValue !== value) {
        return yield* AcpErrors.AcpRequestError.invalidParams(
          `lume did not apply "${value}" through its model config option.`,
        );
      }
      return value;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((error) =>
          input.model === "default" && error._tag === "AcpRequestError"
            ? new AcpModelSelectionError({
                model: input.model,
                reason: `Cannot restore lume's initial selection: ${error.message}`,
                cause: error,
              })
            : error,
        ),
      ),
  );
}
