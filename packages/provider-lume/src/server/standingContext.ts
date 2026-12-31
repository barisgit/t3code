import { type SessionWatch, TranscriptPages } from "@repo/session-client";
import { AGENT_CONTEXT_EDIT, type AgentSession, type Entry } from "@repo/session-model";
import type { InputPart, TranscriptView, TurnPart, TurnView } from "@repo/transcript";

import { LUME_T3_INPUT, lumeOwnInput, lumeSentContext } from "./projection.ts";

/** The words that open every version of the text `buildRuntimeContext` gives lume. */
const openingOf = (text: string) => /^[^.,]*/u.exec(text)![0];

/** What a model's answer shows as. */
const ANSWERS = new Set<TurnPart["kind"]>(["text", "reasoning", "tool", "wait"]);

/**
 * Whether the run of `turn` gave its input to the model: it answered. A run lume refused or could
 * not start ends without that, whatever else it shows.
 */
const ran = (turn: TurnView) =>
  turn.state === "done" || [...turn.parts].some((part) => ANSWERS.has(part.kind));

/** A message that brought a version of the text, and a place in the log before its run. */
type Carrier = NonNullable<ReturnType<typeof lumeSentContext>> & { readonly position: number };

/**
 * The newest input that brought a version of `text`: null when none did since T3 sent such text
 * inside its messages, undefined when it may be further back than `pages` reach.
 */
function newestCarrier(pages: TranscriptPages, text: string): Carrier | null | undefined {
  const { view, boundary } = pages;
  const opening = openingOf(text);
  const carried = (input: TurnView | InputPart, { position }: TurnView) => {
    if (!lumeOwnInput(input.key)) return undefined;
    const sent = lumeSentContext(input.input);
    if (sent === undefined) return input.key.startsWith(LUME_T3_INPUT) ? null : undefined;
    return sent.context.startsWith(opening) ? { ...sent, position } : undefined;
  };
  for (const turn of [...view.turns].toReversed()) {
    for (const run of [turn, ...turn.linked].toReversed())
      for (const part of [...run.parts].toReversed()) {
        const found = part.kind === "input" ? carried(part, turn) : undefined;
        if (found !== undefined) return found;
      }
    // Turns still at work are held from before the loaded part, with a gap between.
    if (view.missingPrefix?.turn === turn.item) return undefined;
    const found = turn.kind === "input" && ran(turn) ? carried(turn, turn) : undefined;
    if (found !== undefined) return found;
    if ("before" in boundary && boundary.before === JSON.stringify(["turn", turn.item]))
      return undefined;
  }
  return boundary.state === "start" ? null : undefined;
}

/** Entries read at a time from the Session's log. */
const LOG_PAGE = 100;

/** Whether a compaction or another context edit took `text` of message `id` from the model. */
function drops({ kind, data }: Entry, id: string, text: string): boolean {
  if (kind !== AGENT_CONTEXT_EDIT) return false;
  const { replace, with: kept } = data as {
    readonly replace?: ReadonlyArray<string>;
    readonly with?: ReadonlyArray<{
      readonly id: string;
      readonly content: ReadonlyArray<{ readonly text?: string }>;
    }>;
  };
  return (
    replace?.includes(id) === true &&
    !kept?.some(
      (message) => message.id === id && message.content.some((part) => part.text?.includes(text)),
    )
  );
}

/**
 * Tells whether a Session's model still has `text` from an earlier message, as its newest version.
 * The Session's history answers it, so it holds after a restart too. A message that still waits,
 * was withdrawn or never reached the model brought nothing. Context edits are read from the log: a
 * late result can compact in a run the transcript shows under an old turn that is not loaded.
 */
export function makeLumeHasContext() {
  /** How far the log after a message was read without an edit that dropped it. */
  let read: { readonly id: string; readonly seq: number } | undefined;
  const kept = async (session: Pick<AgentSession, "history">, carrier: Carrier, text: string) => {
    const { id } = carrier.prompt;
    let after = read?.id === id ? read.seq : carrier.position;
    for (;;) {
      const entries = await session.history({ after, limit: LOG_PAGE });
      if (entries.some((entry) => drops(entry, id, text))) return false;
      after = entries.at(-1)?.seq ?? after;
      read = { id, seq: after };
      if (entries.length < LOG_PAGE) return true;
    }
  };
  return async (
    session: Pick<AgentSession, "page" | "history">,
    watch: SessionWatch<TranscriptView>,
    text: string,
  ): Promise<boolean> => {
    const pages = new TranscriptPages(session, watch);
    try {
      for (;;) {
        const carrier = newestCarrier(pages, text);
        if (carrier !== undefined)
          return (
            carrier !== null &&
            `${carrier.context}\n\n`.startsWith(`${text}\n\n`) &&
            (await kept(session, carrier, text))
          );
        if (pages.boundary.state !== "earlier") return false;
        await pages.loadEarlier();
      }
    } finally {
      pages.close();
    }
  };
}
