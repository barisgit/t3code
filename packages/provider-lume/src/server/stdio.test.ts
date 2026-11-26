import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeLumeStdio } from "./stdio.ts";

const PATH = process.env.PATH;

describe("lume stdio entry", () => {
  it.live(
    "frames the started entry's stdio in its folder and environment, and reaps it on close",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lume-stdio-" });
        const command = writeFakeCli({
          directory,
          name: "lu",
          source: `
          const hello = { args: process.argv.slice(2), cwd: process.cwd(), test: process.env.LUME_TEST ?? null, home: process.env.HOME ?? null };
          process.stdout.write(JSON.stringify(hello) + "\\n");
          process.stdin.pipe(process.stdout);
        `,
        });
        const stdio = yield* makeLumeStdio({
          command,
          args: ["serve", "--stdio"],
          cwd: directory,
          env: { PATH, LUME_TEST: "configured" },
        });
        const connection = yield* Effect.promise(() => stdio.open());
        const frames: Array<unknown> = [];
        let arrived = () => {};
        connection.onFrame((frame) => {
          frames.push(frame);
          arrived();
        });
        const received = (count: number) =>
          Effect.promise(
            () =>
              new Promise<void>((done) => {
                arrived = () => frames.length >= count && done();
                arrived();
              }),
          );

        yield* received(1);
        const realDirectory = yield* fs.realPath(directory);
        assert.deepEqual(frames[0], {
          args: ["serve", "--stdio"],
          cwd: realDirectory,
          test: "configured",
          home: null,
        });
        connection.send({ echo: "frame" } as never);
        yield* received(2);
        assert.deepEqual(frames[1], { echo: "frame" });

        // Ending stdin ends the entry well inside the grace that would signal it.
        yield* Effect.promise(() => connection.close()).pipe(Effect.timeout("2 seconds"));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
