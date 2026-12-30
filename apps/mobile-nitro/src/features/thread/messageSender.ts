import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadShells } from "../../state/threads.ts";

const noThread = Atom.make(null);
const selectTitle = (shell: { readonly title: string } | null) => shell?.title.trim();

/** The thread another agent's message came from, and that thread's title when this app knows it. */
export function useMessageSender(
  environmentId: EnvironmentId,
  message:
    | {
        readonly senderThreadId?: ThreadId | undefined;
        readonly linkedSender?: (ScopedThreadRef & { readonly title: string }) | undefined;
      }
    | undefined,
): { readonly ref: ScopedThreadRef | null; readonly title: string | undefined } {
  // A linked environment's agent sent it from a thread there.
  const linked = message?.linkedSender;
  const ref =
    linked ??
    (message?.senderThreadId ? { environmentId, threadId: message.senderThreadId } : null);
  const title = useAtomValue(
    ref === null ? noThread : environmentThreadShells.quietThreadShellAtom(ref),
    selectTitle,
  );
  return { ref, title: title || linked?.title.trim() };
}
