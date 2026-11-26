import { type Connection, streamConnection } from "@repo/wire";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

/** The `lu` stdio entry T3 starts, with the instance's filtered environment. */
export interface LumeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

// The entry ends on stdin EOF; signals are only for one that hangs.
const EXIT_GRACE = "3 seconds";
const TERMINATION_GRACE = "1 second";
/** The newest stderr kept to explain a failed start; it may hold paths, so it is never logged. */
const STDERR_TAIL_CHARS = 2048;

/**
 * Starts `command` once per call of `open`, each process in its own child of the caller's scope,
 * and frames its stdio with the wire's `streamConnection`. Closing the connection ends stdin, gives
 * the process a grace to exit, then signals its process group; closing the caller's scope reaps
 * every process still running.
 */
export const makeLumeStdio = Effect.fn("LumeStdio.make")(function* (command: LumeCommand) {
  const parent = yield* Effect.scope;
  const run = Effect.runPromiseWith(
    yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>(),
  );
  let stderrTail = "";

  const spawn = Effect.fn("LumeStdio.spawn")(function* (scope: Scope.Scope) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const resolved = yield* resolveSpawnCommand(command.command, [...command.args], {
      env: command.env,
    });
    const child = yield* spawner
      .spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          cwd: command.cwd,
          env: command.env,
          extendEnv: false,
          shell: resolved.shell,
          detached: platform !== "win32",
        }),
      )
      .pipe(Scope.provide(scope));

    let exited = false;
    const signal = (value: NodeJS.Signals | 0): boolean => {
      try {
        if (platform === "win32") process.kill(Number(child.pid), value);
        else signalProcessGroup(Number(child.pid), value);
        return true;
      } catch {
        return false;
      }
    };
    const hasExited = () => exited || !signal(0);
    const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done>();

    // Finalizers run in reverse: end stdin first, then give the process time to exit on its own.
    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        if (hasExited()) return;
        yield* child.exitCode.pipe(Effect.timeoutOption(EXIT_GRACE), Effect.ignore);
        if (hasExited() || !signal("SIGTERM")) return;
        yield* Effect.sleep(TERMINATION_GRACE);
        if (!hasExited()) signal("SIGKILL");
      }).pipe(Effect.uninterruptible),
    );
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => Queue.endUnsafe(outgoing)),
    );

    yield* child.exitCode.pipe(
      Effect.tap(() => Effect.sync(() => (exited = true))),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    yield* Stream.fromQueue(outgoing).pipe(
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const decoder = new TextDecoder();
    yield* child.stderr.pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(
            -STDERR_TAIL_CHARS,
          );
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );

    const connection = streamConnection({
      readable: Stream.toReadableStream(child.stdout),
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => {
          Queue.offerUnsafe(outgoing, chunk);
        },
        close: () => {
          Queue.endUnsafe(outgoing);
        },
        abort: () => {
          Queue.endUnsafe(outgoing);
        },
      }),
    });
    return connection;
  });

  /** One started process's framed stdio; a connection T3 or the process ends reaps the process. */
  const open = (): Promise<Connection> =>
    run(
      Effect.gen(function* () {
        stderrTail = "";
        const scope = yield* Scope.fork(parent);
        const connection = yield* spawn(scope).pipe(
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        const reap = () => run(Scope.close(scope, Exit.void));
        connection.onClose(() => {
          reap().catch(() => undefined);
        });
        return {
          ...connection,
          protected: true,
          close: async (stated) => {
            await connection.close(stated);
            await reap();
          },
        } satisfies Connection;
      }),
    );

  return {
    open,
    /** The newest stderr of the latest process, to explain why it could not serve. */
    diagnostic: () => stderrTail.trim(),
  };
});

export type LumeStdio = Effect.Success<ReturnType<typeof makeLumeStdio>>;
