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

/**
 * The `lu` stdio entry T3 starts, with the instance's filtered environment. The entry relays the
 * host composition's Session protocol, so it always runs with `LUME_RUNTIME=host`.
 */
export interface LumeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

// The entry ends on stdin EOF; signals are only for one that hangs or leaves processes behind.
const EXIT_GRACE = "3 seconds";
const TERMINATION_GRACE = "1 second";
/** The newest stderr kept to explain a failed start; it may hold paths, so it is never logged. */
const STDERR_TAIL_CHARS = 2048;

/**
 * Starts `command` per `open` in a child of the caller's scope and frames its stdio. Closing the
 * connection ends stdin, gives a grace to exit, then the spawner kills what is left of its process
 * group, even after the leader exited; closing the caller's scope reaps every process.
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
    const env = { ...command.env, LUME_RUNTIME: "host" };
    const resolved = yield* resolveSpawnCommand(command.command, [...command.args], { env });
    const child = yield* spawner
      .spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          cwd: command.cwd,
          env,
          extendEnv: false,
          shell: resolved.shell,
          detached: platform !== "win32",
          forceKillAfter: TERMINATION_GRACE,
        }),
      )
      .pipe(Scope.provide(scope));
    const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done>();

    // Finalizers run in reverse, before the spawner's release: end stdin first, then give the
    // process time to exit on its own.
    yield* Scope.addFinalizer(
      scope,
      child.exitCode.pipe(Effect.timeoutOption(EXIT_GRACE), Effect.ignore, Effect.uninterruptible),
    );
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => Queue.endUnsafe(outgoing)),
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
        // The process's own end and T3's close both reap; each waits for the same release.
        let reaping: Promise<void> | undefined;
        const reap = () => (reaping ??= run(Scope.close(scope, Exit.void)));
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
