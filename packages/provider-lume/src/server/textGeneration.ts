import type { Json } from "@repo/data";
import type { ConnectedClient } from "@repo/session-client";
import { modelSelection, selectedModel } from "@repo/session-model";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { fitImages, userMessage } from "./message.ts";
import { lumeSelect } from "./selection.ts";

const LUME_TIMEOUT = "3 minutes";
const CONNECTION_FAILED = "The connection to lume failed during text generation.";

const LumeReply = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), output: Schema.Unknown }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Struct({ kind: Schema.String, retryable: Schema.Boolean }),
  }),
]);
const decodeReply = Schema.decodeUnknownEffect(LumeReply);

/** Lume's own messages can hold paths or provider text, and T3 logs these errors, so T3 words them. */
function failureDetail(kind?: string) {
  switch (kind) {
    case "quota":
      return "The quota of lume's provider account is used up.";
    case "rate_limit":
      return "lume's provider is limiting requests. Try again later.";
    case "auth":
      return "lume's provider refused the sign-in, or there is none. Sign in to it in lume.";
    // Lume gives an unknown model or level no kind of its own.
    case "invalid_request":
      return "The request was rejected. Check that lume offers the chosen text generation model and thinking level.";
    case "overflow":
      return "The request is too large for the chosen text generation model.";
    case "aborted":
      return "lume cancelled the text generation request.";
    default:
      return "lume could not generate the text. Try again, or choose another text generation model.";
  }
}

/** The model reference `raw` runs; lume resolves Auto as it would for a new Session. */
async function modelReference(client: ConnectedClient, raw: ModelSelection) {
  const picked = lumeSelect(raw);
  if (picked.model !== undefined) {
    const { thinking } = picked;
    return selectedModel({
      ...modelSelection(picked.model),
      ...(thinking === undefined ? {} : { thinking }),
    });
  }
  const { preview } = await client.roles.catalogue({ preview: picked });
  return preview?.model === undefined
    ? undefined
    : selectedModel({ ...preview, model: preview.model });
}

/** T3's text generation as single model calls on lume's `ai` extension, without a Session. */
export const makeLumeTextGeneration = Effect.fn("makeLumeTextGeneration")(function* (
  client: () => Promise<ConnectedClient>,
) {
  const providerHost = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;

  const generate: TextGenerationOperations.Runner = Effect.fn("LumeTextGeneration.generate")(
    function* (request) {
      const { operation, prompt, outputSchema } = request;
      const failure = (detail: string, cause?: unknown) =>
        new TextGenerationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
      // T3 logs these errors, and a connection's failure can quote lume's stderr and paths.
      const attempt = <A>(detail: string, run: (signal: AbortSignal) => Promise<A>) =>
        Effect.tryPromise({ try: run, catch: () => failure(detail) });

      const connected = yield* attempt(
        "lume is unreachable. Open a lume thread to see the reason.",
        client,
      );
      const model = yield* attempt(CONNECTION_FAILED, () =>
        modelReference(connected, request.modelSelection),
      );
      if (model === undefined)
        return yield* failure(
          "lume did not say which model Auto uses. Choose a lume model for text generation.",
        );
      const id = yield* randomUuidV4;
      const output = toJsonSchemaObject(outputSchema) as Json;
      const input = yield* fitImages({
        attachments: request.attachments ?? [],
        providerHost,
        fileSystem,
        // The prompt describes every attachment, so an unreadable image is only described.
        unreadable: () => Effect.void,
        build: (images) => {
          const message = userMessage(id, [{ type: "text", text: prompt }, ...images.values()]);
          const value = { model, messages: [message], output } as unknown as Json;
          const frame = { op: "extension.call", args: ["ai", "generate", value, {}] };
          return Effect.succeed({ value, frame });
        },
      });
      const outcome = yield* attempt(CONNECTION_FAILED, (signal) =>
        connected.extension.call("ai", "generate", input, { signal }),
      ).pipe(TextGenerationOperations.timeoutResponse(request));
      if ("failed" in outcome) {
        const { reason } = outcome.failed;
        if (reason === "unavailable" || reason === "no-such-operation")
          return yield* new TextGenerationError({
            operation,
            detail:
              "This lume cannot generate text: its ai extension is missing or off. Update lume, turn the extension on, or choose another text generation model.",
            retryable: false,
          });
        return yield* failure(failureDetail());
      }
      const invalid = "lume returned invalid structured output.";
      const reply = yield* decodeReply(outcome.value).pipe(Effect.mapError(() => failure(invalid)));
      if (!reply.ok)
        return yield* new TextGenerationError({
          operation,
          detail: failureDetail(reply.error.kind),
          retryable: reply.error.retryable,
        });
      return yield* Schema.decodeUnknownEffect(outputSchema)(reply.output).pipe(
        Effect.mapError((cause) => failure(invalid, cause)),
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
});
