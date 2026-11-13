import type { SessionChoice, SessionModelsResult } from "@repo/protocol";
import type { ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { LumeConnection } from "./connection.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import { restoreInitialSelection } from "./initialSelection.ts";
import {
  lumeContextWindow,
  lumeSelectionChoices,
  lumeThinkingOption,
  parseLumeModelSlug,
  sameLumeSelection,
  sameLumeTarget,
  type LumeSelection,
} from "./selection.ts";

const choose = (conn: LumeConnection) => (choice: SessionChoice) =>
  lumeCall("session.choose", () => conn.attachment.choose(choice));

/**
 * Applies the picker's selection only when it differs from the last one applied, so a thread left
 * on Default never writes a choice. Default restores what the Session had when T3 opened it.
 * Returns the model the Session now runs.
 */
export const applyLumeSelection = Effect.fn("LumeSelection.apply")(function* (
  conn: LumeConnection,
  selection: ModelSelection,
  instanceId: ProviderInstanceId,
  catalogRef: SubscriptionRef.SubscriptionRef<SessionModelsResult | undefined> | undefined,
) {
  if (selection.instanceId !== instanceId)
    return yield* lumeProtocolError("This model selection belongs to another lume instance");
  const target = parseLumeModelSlug(selection.model);
  const thinking = lumeThinkingOption(selection);
  const desired: LumeSelection =
    target.kind === "default"
      ? { ...conn.initial, ...(thinking === undefined ? {} : { thinking }) }
      : {
          ...(target.kind === "role"
            ? { role: { preset: target.preset, role: target.role } }
            : { model: target.model }),
          ...(thinking === undefined ? {} : { thinking }),
        };
  if (sameLumeSelection(desired, conn.applied)) return undefined;
  if (!conn.choices)
    return yield* lumeProtocolError(
      "This lume version cannot change a session's model. Update lume, or keep Default.",
    );
  // A role or model choice resets what follows it, so only a thinking change goes alone.
  if (sameLumeTarget(desired, conn.applied)) {
    if (desired.thinking !== undefined)
      yield* choose(conn)({ kind: "thinking", level: desired.thinking });
  } else if (target.kind === "default") {
    yield* restoreInitialSelection(
      conn.initial === undefined ? undefined : desired,
      choose(conn),
      lumeProtocolError,
    );
  } else {
    for (const choice of lumeSelectionChoices(desired)) yield* choose(conn)(choice);
  }
  conn.applied = desired;
  const catalog = yield* lumeCall("session.models", () => conn.attachment.models());
  conn.catalog = catalog;
  if (catalogRef) yield* SubscriptionRef.set(catalogRef, catalog);
  return catalog.current ?? selection.model;
});

/** The context window of the model `selection` runs on this connection's Session. */
export function lumeSelectionContextWindow(
  conn: LumeConnection | undefined,
  selection: ModelSelection,
) {
  const catalog = conn?.catalog;
  const pairModel = (preset: string | undefined, role: string | undefined) =>
    catalog?.roles?.find((pair) => pair.preset === preset && pair.role === role)?.model;
  const target = parseLumeModelSlug(selection.model);
  const model =
    target.kind === "model"
      ? target.model
      : target.kind === "role"
        ? pairModel(target.preset, target.role)
        : (conn?.initial?.model ??
          pairModel(conn?.initial?.role?.preset, conn?.initial?.role?.role));
  return lumeContextWindow(catalog, model);
}
