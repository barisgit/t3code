import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const CREDENTIAL_TARGET_ID = "openrouter";
const HOST_STOP_TIMEOUT = Duration.seconds(30);

const CredentialRecord = Schema.Struct({
  version: Schema.Literal(3),
  targetId: Schema.Literal(CREDENTIAL_TARGET_ID),
  credential: Schema.Struct({ kind: Schema.Literal("api-key"), value: Schema.String }),
});
const encodeCredentialRecord = Schema.encodeSync(Schema.fromJsonString(CredentialRecord));

/** Directory variables that point lume's config, data, state, cache and host at one root. */
export function lumeRootEnvironment(root: string): Record<string, string> {
  return {
    XDG_CONFIG_HOME: `${root}/config`,
    XDG_DATA_HOME: `${root}/data`,
    XDG_STATE_HOME: `${root}/state`,
    XDG_CACHE_HOME: `${root}/cache`,
    LUME_HOST_DIR: `${root}/host`,
  };
}

class LumeRecorderTeardownError extends Schema.TaggedError<LumeRecorderTeardownError>()(
  "LumeRecorderTeardownError",
  { message: Schema.String },
) {}

/**
 * Removes the credential first, whatever follows. The root, which routes clients to the root's
 * supervisor, goes only once `host stop --force` exits 0, which lume does after the supervisor
 * exited; otherwise it stays so the supervisor can still be found and stopped.
 */
const teardownLumeRecorderRoot = Effect.fn("LumeRecorder.teardownRoot")(function* (
  root: string,
  hostStop: ChildProcess.Command,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const credentialRemoved = Exit.isSuccess(
    yield* fs
      .remove(`${root}/state/lume/credentials`, { recursive: true, force: true })
      .pipe(Effect.exit),
  );
  const stopped = yield* spawner.exitCode(hostStop).pipe(
    Effect.timeoutOption(HOST_STOP_TIMEOUT),
    Effect.map(Option.exists((code) => code === 0)),
    Effect.orElseSucceed(() => false),
  );
  if (stopped && credentialRemoved) return yield* fs.remove(root, { recursive: true, force: true });
  const variables = Object.entries(lumeRootEnvironment(root))
    .map(([name, value]) => `${name}=${value}`)
    .join(" ");
  return yield* new LumeRecorderTeardownError({
    message: [
      ...(credentialRemoved ? [] : [`Could not remove the credential in ${root}/state/lume.`]),
      ...(stopped
        ? []
        : [
            `lume did not confirm its supervisor stopped, so ${root} is kept.`,
            `Stop it with: ${variables} lume host stop --force, then remove ${root}.`,
          ]),
    ].join(" "),
  });
});

/**
 * A private lume root whose credential vault holds the key; torn down when the scope closes,
 * whether the recording succeeded, failed or was interrupted.
 */
export const provisionLumeRecorderRoot = Effect.fn("LumeRecorder.provisionRoot")(function* (input: {
  readonly apiKey: string;
  readonly settings: string | undefined;
  readonly hostStop: (root: string) => ChildProcess.Command;
}) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ prefix: "lume-record-" }),
    (created) => teardownLumeRecorderRoot(created, input.hostStop(created)).pipe(Effect.orDie),
  );
  yield* fs.chmod(root, 0o700);
  for (const name of ["config", "data", "state", "cache", "host"]) {
    yield* fs.makeDirectory(`${root}/${name}`, { mode: 0o700 });
  }
  const credentials = `${root}/state/lume/credentials`;
  yield* fs.makeDirectory(credentials, { recursive: true, mode: 0o700 });
  yield* fs.chmod(`${root}/state/lume`, 0o700);
  yield* fs.chmod(credentials, 0o700);
  const digest = yield* Digest.Digest;
  const targetKey = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(CREDENTIAL_TARGET_ID),
  );
  yield* fs.writeFileString(
    `${credentials}/${targetKey}.credential.json`,
    `${encodeCredentialRecord({
      version: 3,
      targetId: CREDENTIAL_TARGET_ID,
      credential: { kind: "api-key", value: input.apiKey },
    })}\n`,
    { mode: 0o600 },
  );
  if (input.settings !== undefined) {
    yield* fs.makeDirectory(`${root}/config/lume`, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(`${root}/config/lume/settings.json`, input.settings);
  }
  return root;
}, Effect.provide(Digest.layerWebCrypto));
