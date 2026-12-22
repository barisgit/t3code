import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ConnectError } from "@repo/session-client";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { lumeStdioConnector, makeLumeLink } from "./connection.ts";
import { errorText } from "./errors.ts";
import { makeLumeStdio } from "./stdio.ts";

const PATH = process.env.PATH;

/** Whether process `pid` still exists. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A fake `lu` in a scoped folder, started the way the provider starts the real one. */
const fakeEntry = Effect.fnUntraced(function* (source: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lume-stdio-" });
  const command = writeFakeCli({ directory, name: "lu", source });
  const stdio = yield* makeLumeStdio({
    command,
    args: ["wire"],
    cwd: directory,
    env: { PATH, LUME_TEST: "configured" },
  });
  return { directory, stdio };
});

/** The pid a fake entry wrote to `pid` in its folder when it started. */
const pidOf = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  return Number(yield* fs.readFileString(`${directory}/pid`));
});

describe("lume stdio entry", () => {
  it.live(
    "frames the started entry's stdio in its folder and host-mode environment, and reaps it on close",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { directory, stdio } = yield* fakeEntry(`
          const hello = {
            args: process.argv.slice(2),
            cwd: process.cwd(),
            test: process.env.LUME_TEST ?? null,
            runtime: process.env.LUME_RUNTIME ?? null,
            home: process.env.HOME ?? null,
          };
          process.stdout.write(JSON.stringify(hello) + "\\n");
          process.stdin.pipe(process.stdout);
        `);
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
          args: ["wire"],
          cwd: realDirectory,
          test: "configured",
          runtime: "host",
          home: null,
        });
        connection.send({ echo: "frame" } as never);
        yield* received(2);
        assert.deepEqual(frames[1], { echo: "frame" });

        // Ending stdin ends the entry well inside the grace that would signal it.
        yield* Effect.promise(() => connection.close()).pipe(Effect.timeout("2 seconds"));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("closes an entry that never answers hello, with its process, as unreachable", () =>
    Effect.gen(function* () {
      const { directory, stdio } = yield* fakeEntry(`
        import { writeFileSync } from "node:fs";
        writeFileSync("pid", String(process.pid));
        process.stdin.resume();
      `);
      const connect = lumeStdioConnector(stdio.open, 1_000);
      const error = yield* Effect.promise(() =>
        connect(new AbortController().signal).then(
          () => undefined,
          (error: unknown) => error,
        ),
      ).pipe(Effect.timeout("5 seconds"));
      assert.instanceOf(error, ConnectError);
      assert.equal((error as ConnectError).reason, "unreachable");
      assert.match((error as ConnectError).message, /did not answer/);
      assert.isFalse(alive(yield* pidOf(directory)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("connects again after the command was missing for a start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, stdio } = yield* fakeEntry(`
        import { createInterface } from "node:readline";
        createInterface({ input: process.stdin }).on("line", (line) => {
          const { id } = JSON.parse(line);
          process.stdout.write(JSON.stringify({ id, value: 1 }) + "\\n");
        });
      `);
      const { link, client, close } = makeLumeLink(
        lumeStdioConnector(stdio.open, 5_000),
        stdio.diagnostic,
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => close()));
      const reaches = (state: string) =>
        Effect.callback<void>((resume) => {
          const check = () => link.link.view.state === state && resume(Effect.void);
          const off = link.link.subscribe(check);
          check();
          return Effect.sync(off);
        }).pipe(Effect.timeout("8 seconds"));
      const first = yield* Effect.promise(() => client());

      // An upgrade replaces the command while the host goes away.
      yield* fs.rename(`${directory}/lu`, `${directory}/lu.away`);
      yield* Effect.promise(() => first.close());
      yield* reaches("waiting");
      const refused = yield* Effect.promise(() =>
        client().then(
          () => "connected",
          (error: unknown) => errorText(error, ""),
        ),
      );
      assert.match(refused, /lume is unreachable: its command did not start/);
      yield* fs.rename(`${directory}/lu.away`, `${directory}/lu`);
      yield* reaches("open");
      yield* Effect.promise(() => client());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses an entry that speaks another protocol version, and reaps its process", () =>
    Effect.gen(function* () {
      const { directory, stdio } = yield* fakeEntry(`
        import { writeFileSync } from "node:fs";
        import { createInterface } from "node:readline";
        writeFileSync("pid", String(process.pid));
        // It answers, then ignores stdin's end, so only a signal ends it.
        setInterval(() => undefined, 1000);
        createInterface({ input: process.stdin }).once("line", (line) => {
          const { id } = JSON.parse(line);
          const error = { code: "version", message: "This server speaks version 999." };
          process.stdout.write(JSON.stringify({ id, error }) + "\\n");
        });
      `);
      const connect = lumeStdioConnector(stdio.open, 5_000);
      const error = yield* Effect.promise(() =>
        connect(new AbortController().signal).then(
          () => undefined,
          (error: unknown) => error,
        ),
      ).pipe(Effect.timeout("8 seconds"));
      assert.instanceOf(error, ConnectError);
      assert.equal((error as ConnectError).reason, "version");
      assert.isFalse(alive(yield* pidOf(directory)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("kills what the entry leaves in its process group after it exits", () =>
    Effect.gen(function* () {
      const { stdio } = yield* fakeEntry(`
        import { spawn } from "node:child_process";
        // The leftover shares the entry's stdout and reports itself once it ignores SIGTERM.
        spawn(process.execPath, ["-e", "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000); process.stdout.write(JSON.stringify({ left: process.pid }) + String.fromCharCode(10));"], { stdio: ["ignore", "inherit", "ignore"] });
        process.stdin.on("end", () => process.exit(0));
        process.stdin.resume();
      `);
      const connection = yield* Effect.promise(() => stdio.open());
      const left = yield* Effect.promise(
        () =>
          new Promise<number>((done) =>
            connection.onFrame((frame) => done((frame as unknown as { left: number }).left)),
          ),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (alive(left)) process.kill(left, "SIGKILL");
        }),
      );
      yield* Effect.promise(() => connection.close()).pipe(Effect.timeout("8 seconds"));
      assert.isFalse(alive(left));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
