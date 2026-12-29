import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as Effect from "effect/Effect";

// lume's built-in API-key variables; its saved host login remains owned by lume.
const CREDENTIAL_VARIABLES = new Set([
  "ANTHROPIC_API_KEY",
  "COHERE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "VOYAGE_API_KEY",
]);

/**
 * The environment lume starts with: the inherited one without lume's built-in API-key variables,
 * so ambient keys never reach it, then the instance's configured variables. A key the user
 * configures for the instance is their explicit choice and is kept.
 */
export const lumeInstanceEnvironment = Effect.fn("LumeProvider.instanceEnvironment")(function* (
  environment: ProviderInstanceEnvironment | undefined,
  base: NodeJS.ProcessEnv,
) {
  const filtered = Object.fromEntries(
    Object.entries(base).filter(([name]) => !CREDENTIAL_VARIABLES.has(name.toUpperCase())),
  );
  return yield* mergeProviderInstanceEnvironment(environment, filtered);
});
