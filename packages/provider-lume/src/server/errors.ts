import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export const LUME_PROVIDER = ProviderDriverKind.make("lume");

const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

/** The reason a rejection gives, or `fallback`. */
export const errorText = (cause: unknown, fallback: string) => {
  const failure = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  if (isProtocolError(failure)) return failure.detail;
  return failure instanceof Error && failure.message ? failure.message : fallback;
};

export const lumeProtocolError = (detail: string, payload?: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver: LUME_PROVIDER,
    detail,
    ...(payload === undefined ? {} : { payload }),
  });

/** Runs one client request; a rejection becomes a protocol error naming the operation. */
export const lumeCall = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      lumeProtocolError(`lume ${operation} failed: ${errorText(cause, "no reason given")}`, cause),
  });
