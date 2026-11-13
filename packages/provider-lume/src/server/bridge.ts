import {
  encodeFrame,
  FrameDecoder,
  FrameHub,
  type ClientRoute,
  type Frame,
  type FramedConnection,
} from "@repo/client";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

export class LumeBridgeError extends Schema.TaggedError<LumeBridgeError>()("LumeBridgeError", {
  operation: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `lume protocol bridge ${this.operation} failed.`;
  }
}

export interface LumeBridgeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

// The bridge detaches and exits on stdin EOF; signals are only for a bridge that hangs.
const EXIT_GRACE = "3 seconds";
const TERMINATION_GRACE = "1 second";

/**
 * Spawns one `lume protocol` bridge in the current scope and frames its stdio. Closing the scope
 * ends stdin, which detaches the bridge's connection; it never stops Sessions or the host.
 */
const openLumeBridge = Effect.fn("LumeBridge.open")(function* (input: LumeBridgeCommand) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const spawnCommand = yield* resolveSpawnCommand(input.command, [...input.args], {
    env: input.env,
  }).pipe(Effect.mapError((cause) => new LumeBridgeError({ operation: "spawn", cause })));
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.cwd,
        env: input.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
      }),
    )
    .pipe(Effect.mapError((cause) => new LumeBridgeError({ operation: "spawn", cause })));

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
  const hub = new FrameHub();
  const encoder = new TextEncoder();

  // Finalizers run in reverse: end stdin first, then give the bridge time to exit on its own.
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
    Effect.sync(() => {
      Queue.endUnsafe(outgoing);
      hub.emitClose("closed");
    }),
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
  // stderr may carry prompts or paths; drain it without logging its text.
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));

  const decoder = new FrameDecoder();
  yield* child.stdout.pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        for (const frame of decoder.push(chunk)) hub.emitFrame(frame);
      }),
    ),
    Effect.exit,
    Effect.flatMap((exit) =>
      Effect.sync(() =>
        hub.emitClose(Exit.isSuccess(exit) ? "lume bridge closed" : "lume bridge output failed"),
      ),
    ),
    Effect.forkIn(scope),
  );

  return {
    send: (frame: Frame) => {
      if (!hub.closed) Queue.offerUnsafe(outgoing, encoder.encode(encodeFrame(frame)));
    },
    onFrame: (handler: (frame: Frame) => void) => hub.onFrame(handler),
    onClose: (handler: (reason?: string) => void) => hub.onClose(handler),
    maxFrameBytes: decoder.maxFrameBytes,
  };
});

/**
 * The client's `open`: one bridge per route, each in its own child of `parent`, so the client's
 * `close` of a route reaps that bridge and closing `parent` reaps the rest.
 */
export const makeLumeRouteOpener = Effect.fn("LumeBridge.makeRouteOpener")(function* (
  parent: Scope.Scope,
  command: (route: ClientRoute) => LumeBridgeCommand,
) {
  const run = Effect.runPromiseWith(
    yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>(),
  );
  return (route: ClientRoute): Promise<FramedConnection> =>
    run(
      Effect.gen(function* () {
        const scope = yield* Scope.fork(parent);
        const connection = yield* openLumeBridge(command(route)).pipe(
          Scope.provide(scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        return {
          ...connection,
          close: () => run(Scope.close(scope, Exit.void)),
        } satisfies FramedConnection;
      }),
    );
});
