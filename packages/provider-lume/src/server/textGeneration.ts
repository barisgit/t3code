import type { Json } from "@repo/data";
import type { ConnectedClient } from "@repo/session-client";
import { modelSelection, selectedModel } from "@repo/session-model";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { errorText } from "./errors.ts";
import { lumeSelect } from "./selection.ts";

const LUME_TIMEOUT = "3 minutes";

const LumeReply = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), output: Schema.Unknown }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.Struct({ message: Schema.String }) }),
]);

const decodeReply = Schema.decodeUnknownEffect(LumeReply);

/** The model reference `raw` runs; lume resolves Auto as it would for a new Session. */
async function modelReference(client: ConnectedClient, raw: ModelSelection): Promise<string> {
  const picked = lumeSelect(raw);
  if (picked.model !== undefined) {
    const { thinking } = picked;
    return selectedModel({
      ...modelSelection(picked.model),
      ...(thinking === undefined ? {} : { thinking }),
    });
  }
  const { preview } = await client.roles.catalogue({ preview: picked });
  if (preview?.model === undefined)
    throw new Error(
      "lume did not say which model Auto uses. Choose a lume model for text generation.",
    );
  return selectedModel({ ...preview, model: preview.model });
}

/** T3's text generation as single model calls on lume's `ai` extension, without a Session. */
export const makeLumeTextGeneration = (client: () => Promise<ConnectedClient>) => {
  const generate: TextGenerationOperations.Runner = Effect.fn("LumeTextGeneration.generate")(
    function* (request) {
      const { operation, prompt, outputSchema } = request;
      const failure = (detail: string, cause?: unknown) =>
        new TextGenerationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
      const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
        Effect.tryPromise({
          try: run,
          catch: (cause) => failure(errorText(cause, "lume text generation failed."), cause),
        });

      const connected = yield* attempt(client);
      const model = yield* attempt(() => modelReference(connected, request.modelSelection));
      const outcome = yield* attempt((signal) =>
        connected.extension.call(
          "ai",
          "generate",
          { model, prompt, output: toJsonSchemaObject(outputSchema) as Json },
          { signal },
        ),
      ).pipe(TextGenerationOperations.timeoutResponse(request));
      if ("failed" in outcome) {
        const { reason, message } = outcome.failed;
        return yield* failure(
          reason === "unavailable" || reason === "no-such-operation"
            ? "This lume cannot generate text: its ai extension is missing or off. Update lume, turn the extension on, or choose another text generation model."
            : `lume refused the text generation request: ${message}`,
        );
      }
      const invalid = (cause: unknown) =>
        failure("lume returned invalid structured output.", cause);
      const reply = yield* decodeReply(outcome.value).pipe(Effect.mapError(invalid));
      if (!reply.ok) return yield* failure(`lume text generation failed: ${reply.error.message}`);
      return yield* Schema.decodeUnknownEffect(outputSchema)(reply.output).pipe(
        Effect.mapError(invalid),
      );
    },
    (effect, { operation }) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: LUME_TIMEOUT,
          orElse: () =>
            Effect.fail(new TextGenerationError({ operation, detail: "lume request timed out." })),
        }),
      ),
  );

  return TextGenerationOperations.fromRunner(
    "LumeTextGeneration",
    TextGenerationOperations.withoutInvestigation("lume", generate),
    { timesResponse: true, enforcesOutputSchema: true },
  );
};
