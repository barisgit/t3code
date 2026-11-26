import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { LumeSettings } from "../settings.ts";
import {
  INSTANCE_ID,
  isTerminal,
  layerTest,
  open,
  type Opened,
  sendTurn,
} from "./adapterHarness.testkit.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";
import { lumeProviderModels, lumeSelect } from "./selection.ts";
import { lumeSnapshotModels } from "./status.ts";

const settings = Schema.decodeSync(LumeSettings)({ enabled: true });

const withCatalogue = () => {
  const host = new TestLumeHost();
  host.models = [
    { ref: "anthropic/fast", provider: "anthropic", name: "Fast", thinking: ["low", "high"] },
    { ref: "openai/plain", provider: "openai", name: "Plain", thinking: [] },
  ];
  host.roles = {
    roles: [
      { id: "coder", name: "Coder", model: "anthropic/fast" },
      { id: "scout", name: "Scout", model: "anthropic/fast#low" },
    ],
    presets: [{ id: "lean", name: "Lean", role: "coder", model: "openai/plain" }],
  };
  return host;
};

/** Runs one turn to its end under `model`. */
const turn = Effect.fnUntraced(function* (
  host: TestLumeHost,
  opened: Opened,
  ordinal: number,
  model: string,
  thinking?: string,
) {
  const sent = yield* sendTurn(host, opened, ordinal, {
    model: {
      instanceId: INSTANCE_ID,
      model,
      ...(thinking === undefined ? {} : { options: [{ id: "thinking", value: thinking }] }),
    },
  });
  const session = host.session();
  const item = session.start(sent.key);
  session.write((log) => log.end(item));
  yield* opened.takeEvent(isTerminal);
  return sent.providerTurn;
});

describe("lume model selection", () => {
  it.effect("lists Default, the host's presets, each preset's roles and models with levels", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const opened = yield* open(host);
      const catalog = yield* SubscriptionRef.changes(opened.catalog).pipe(
        Stream.filter((read) => read !== undefined),
        Stream.runHead,
      );
      const models = lumeSnapshotModels(settings, Option.getOrUndefined(catalog));
      assert.deepEqual(
        models.map((model) => model.slug),
        [
          "default",
          "preset:lean",
          "role:lean/coder",
          "role:lean/scout",
          "anthropic/fast",
          "openai/plain",
        ],
      );
      assert.deepEqual(host.catalogueReads, [undefined, "lean"]);
      const thinking = (slug: string) =>
        models
          .find((model) => model.slug === slug)
          ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
            descriptor.type === "select" ? descriptor.options.map((option) => option.id) : [],
          );
      assert.deepEqual(thinking("anthropic/fast"), ["low", "high"]);
      assert.deepEqual(thinking("role:lean/coder"), ["low", "high"]);
      assert.deepEqual(thinking("role:lean/scout"), ["low", "high"]);
      assert.deepEqual(thinking("preset:lean"), []);
      assert.deepEqual(
        models.map((model) => model.subProvider),
        [undefined, "preset", "lean role", "lean role", "anthropic", "openai"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("chooses for the Session once per change, and Default restores its own", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const opened = yield* open(host);
      host.session().running = { model: "openai/plain", role: "agent" };

      const first = yield* turn(host, opened, 1, "anthropic/fast", "high");
      assert.equal(first.model, "anthropic/fast");
      yield* turn(host, opened, 2, "anthropic/fast", "high");
      yield* turn(host, opened, 3, "role:lean/coder");
      yield* turn(host, opened, 4, "default");
      yield* turn(host, opened, 5, "default");
      const scout = yield* turn(host, opened, 6, "role:lean/scout");
      assert.equal(scout.model, "anthropic/fast", "a role's model spec may name a level");

      assert.deepEqual(host.selects, [
        { session: "session-1", model: "anthropic/fast", thinking: "high" },
        { session: "session-1", preset: "lean", role: "coder" },
        { session: "session-1", model: "openai/plain", role: "agent" },
        { session: "session-1", preset: "lean", role: "scout" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("Default restores the whole selection the Session recorded", () =>
    Effect.gen(function* () {
      const host = withCatalogue();
      const opened = yield* open(host);
      const resolved = {
        v: 1,
        model: "openai/plain",
        thinking: "low",
        preset: "lean",
        role: "coder",
      };
      host.session().write((log) => log.noteSwitch({ preset: "lean", resolved }));
      yield* turn(host, opened, 1, "default");

      yield* turn(host, opened, 2, "anthropic/fast");
      yield* turn(host, opened, 3, "default");
      assert.deepEqual(host.selects.at(-1), {
        session: "session-1",
        model: "openai/plain",
        thinking: "low",
        preset: "lean",
        role: "coder",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it("keeps the preset a role was listed under when it is chosen", () => {
    const catalog = {
      models: [],
      presets: [],
      roles: [{ id: "coder", name: "Coder", preset: "lean" }],
    };
    assert.deepEqual(
      lumeProviderModels(catalog).map((model) => model.slug),
      ["default", "role:lean/coder"],
    );
    assert.deepEqual(lumeSelect({ instanceId: INSTANCE_ID, model: "role:lean/coder" }), {
      preset: "lean",
      role: "coder",
    });
    assert.deepEqual(lumeSelect({ instanceId: INSTANCE_ID, model: "role:coder" }), {
      role: "coder",
    });
  });
});
