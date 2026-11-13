import { assert, describe, it } from "@effect/vitest";
import type { ProviderReplayEntry } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { ChildProcess } from "effect/process";

import { LUME_PROVIDER } from "@t3tools/provider-lume/testing";
import {
  LUME_REPLAY_PROTOCOL,
  LumeReplayController,
  type LumeReplayTranscript,
} from "./LumeAdapterV2.testkit.ts";

const transcript = (entries: ReadonlyArray<ProviderReplayEntry>): LumeReplayTranscript => ({
  provider: LUME_PROVIDER,
  protocol: LUME_REPLAY_PROTOCOL,
  version: "lume test",
  scenario: "controller",
  entries,
});

const start = (process = 1): ProviderReplayEntry => ({
  type: "expect_outbound",
  label: process === 1 ? "process_start" : `process_start@p${process}`,
  frame: { type: "process_start", args: ["protocol"] },
});
const request = (id: string, op: string, process = 1): ProviderReplayEntry => ({
  type: "expect_outbound",
  label: process === 1 ? `req:${op}` : `req:${op}@p${process}`,
  frame: { t: "req", id, op, input: {} },
});
const response = (id: string, op: string, process = 1): ProviderReplayEntry => ({
  type: "emit_inbound",
  label: process === 1 ? `res:${op}` : `res:${op}@p${process}`,
  frame: { t: "res", id, result: {} },
});

const spawnProcess = Effect.fnUntraced(function* (controller: LumeReplayController) {
  return controller.spawn(
    ChildProcess.make("lume", ["protocol"]),
    yield* Queue.unbounded<Uint8Array, Cause.Done>(),
  );
});

describe("LumeReplayController", () => {
  it.effect("rejects a write that overtakes its route's pending answer", () =>
    Effect.gen(function* () {
      const controller = new LumeReplayController(
        transcript([
          start(),
          request("c1", "session.choose"),
          response("c1", "session.choose"),
          request("c2", "session.send"),
        ]),
      );
      const route = yield* spawnProcess(controller);
      controller.receive(route, { t: "req", id: "c2", op: "session.send", input: {} });
      controller.receive(route, { t: "req", id: "c1", op: "session.choose", input: {} });
      assert.throws(() => controller.assertComplete(), /frame mismatch/u);
    }),
  );

  it.effect("lets one route's write overtake another route's answer", () =>
    Effect.gen(function* () {
      const controller = new LumeReplayController(
        transcript([
          start(),
          start(2),
          request("c1", "app.subscribe"),
          response("c1", "app.subscribe"),
          request("c1", "session.attach", 2),
          response("c1", "session.attach", 2),
        ]),
      );
      const home = yield* spawnProcess(controller);
      const session = yield* spawnProcess(controller);
      controller.receive(session, { t: "req", id: "c1", op: "session.attach", input: {} });
      controller.receive(home, { t: "req", id: "c1", op: "app.subscribe", input: {} });
      controller.assertComplete();
    }),
  );
});
