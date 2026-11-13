import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import { ChildProcess } from "effect/process";

import { provisionLumeRecorderRoot } from "./lumeRecorderRoot.ts";

const KEY = "sk-test-not-a-real-key";

/** Provisions a root whose `host stop` runs `stop`, closes it, and reports what was left. */
const provisionAndClose = (stop: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const scope = yield* Scope.make();
    const root = yield* provisionLumeRecorderRoot({
      apiKey: KEY,
      settings: undefined,
      hostStop: () => ChildProcess.make(stop, []),
    }).pipe(Scope.provide(scope));
    const credentials = `${root}/state/lume/credentials`;
    assert.lengthOf(yield* fs.readDirectory(credentials), 1);
    const closed = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);
    const kept = yield* fs.exists(root);
    const credentialKept = yield* fs.exists(credentials);
    yield* fs.remove(root, { recursive: true, force: true });
    return { closed, kept, credentialKept };
  });

describe("lume recorder root", () => {
  it.effect("removes the root once lume confirms its host stopped", () =>
    Effect.gen(function* () {
      const result = yield* provisionAndClose("true");
      assert.isTrue(Exit.isSuccess(result.closed));
      assert.isFalse(result.kept);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the root but not the credential when the host stop fails", () =>
    Effect.gen(function* () {
      const result = yield* provisionAndClose("false");
      assert.isTrue(Exit.isFailure(result.closed));
      assert.isTrue(result.kept);
      assert.isFalse(result.credentialKept);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
