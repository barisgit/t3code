import { transcript, transcriptView } from "@repo/transcript";
import type { RoleCatalogue } from "@repo/session-model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PickerSelection } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { LumeLink } from "./connection.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";

export function pickerFacts(
  instanceId: ProviderInstanceId,
  resolved: NonNullable<RoleCatalogue["preview"]>,
  autoModel: boolean,
  autoThinking: boolean,
  preview: boolean,
): PickerSelection {
  const role = resolved.role ?? resolved.harness;
  return {
    preview,
    autoModel,
    autoThinking,
    resolved: {
      instanceId,
      model: resolved.model ?? "default",
      options: [
        ...(resolved.preset ? [{ id: "preset", value: resolved.preset }] : []),
        ...(role ? [{ id: "role", value: role }] : []),
        ...(resolved.thinking ? [{ id: "thinking", value: resolved.thinking }] : []),
      ],
    } satisfies ModelSelection,
  };
}

/** A viewer never opens a writable handle, including after a server restart. */
export function watchLumeSelection(link: LumeLink, instanceId: ProviderInstanceId, id: string) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const changes = yield* Queue.dropping<void>(1);
      const watch = link.link.session(id).watch(transcript, transcriptView());
      const notify = () => {
        Queue.offerUnsafe(changes, undefined);
      };
      const off = watch.subscribe(notify);
      const offFeed = watch.feed.subscribe(notify);
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          off();
          offFeed();
          await watch.close();
        }),
      );
      notify();
      let previous:
        | { selected: typeof watch.view.selected; selection: typeof watch.view.selection }
        | undefined;
      return Stream.fromQueue(changes).pipe(
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            const feed = watch.feed.view;
            if (feed.state === "failed") return yield* lumeProtocolError(feed.error.message);
            if (feed.state !== "live") {
              previous = undefined;
              return null;
            }
            const selected = watch.view.selected;
            const view = watch.view;
            if (
              previous &&
              Equal.equals(previous.selected, selected) &&
              Equal.equals(previous.selection, view.selection)
            )
              return null;
            // A cold read resolves imported intent before any writable open. Running also
            // distinguishes an explicit pin equal to the role head from Auto.
            const running = yield* lumeCall("session.running", async () => {
              const observer = await (await link.client()).sessions.observe(id);
              try {
                return await observer.running();
              } finally {
                await observer.close();
              }
            });
            previous = { selected, selection: view.selection };
            const resolved = running ?? selected;
            if (!resolved) return null;
            return pickerFacts(
              instanceId,
              resolved,
              running !== undefined && !running.overrides?.includes("model"),
              running !== undefined && !running.overrides?.includes("thinking"),
              false,
            );
          }),
        ),
        Stream.filter((selection) => selection !== null),
      );
    }),
  );
}
