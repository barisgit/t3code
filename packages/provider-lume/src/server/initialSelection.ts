import type { SessionChoice, SessionModelsResult } from "@repo/protocol";
import * as Effect from "effect/Effect";

import { lumeSelectionChoices, type LumeSelection } from "./selection.ts";

/**
 * The one seam for T3's **Default** selection, until lume's host can read and restore a Session's
 * initial selection itself; that operation replaces both functions. Capture runs at open, before
 * any T3 write; restore never falls back. See docs/operations/lume-client.md for resumed Sessions.
 */
export function captureInitialSelection(models: SessionModelsResult): LumeSelection {
  const pair = models.roles?.find((role) => role.current === true);
  const model =
    models.current !== null && (pair === undefined || pair.model !== models.current)
      ? models.current
      : undefined;
  return {
    ...(pair === undefined ? {} : { role: { preset: pair.preset, role: pair.role } }),
    ...(model === undefined ? {} : { model }),
    ...(models.thinking?.current === undefined ? {} : { thinking: models.thinking.current }),
  };
}

/** Restores `initial` choice by choice; see {@link captureInitialSelection}. */
export const restoreInitialSelection = Effect.fn("LumeInitialSelection.restore")(function* <E>(
  initial: LumeSelection | undefined,
  choose: (choice: SessionChoice) => Effect.Effect<unknown, E>,
  fail: (detail: string) => E,
) {
  if (initial?.role === undefined && initial?.model === undefined)
    return yield* Effect.fail(
      fail("lume reported no initial preset, role or model for this session to restore"),
    );
  for (const choice of lumeSelectionChoices(initial)) yield* choose(choice);
});
