# Sync the private lume client

These copies contain private lume code. Keep this fork private; do not push them to the public
upstream or open an upstream PR.

From the fork root:

```sh
vp run sync:lume-client /home/blaz/code/lume
# Or select an exact commit, tag, or local bridge branch:
vp run sync:lume-client /home/blaz/code/lume spec/host-native-client-protocol
vp i
vp run build:lume-client
vp test run packages/provider-lume
vp test run apps/server/src/orchestration-v2/testkit/LumeReplayFixtures.integration.test.ts
```

The default source is `/home/blaz/code/lume`, and the default ref is the checkout's local
`origin/main`. The script does not fetch. It resolves the ref once and exports that commit with
`git archive`, never copying working-tree changes. `packages/lume-source.json` records the resolved
commit and runtime workspace closure. Review that file and the lockfile together on each sync.

The `packages/lume-*` workspaces retain their upstream `@repo/*` names so imports inside the copied
code stay intact. The script follows runtime, optional, and peer workspace dependencies from
`@repo/client` and `@repo/protocol`; it does not pull in lume's test or development toolchain.
Only `src`, `schema`, and `schemas` are copied into each package's `vendor` directory. Do not edit
those copies or their generated manifests, tsconfigs, or Vite configs: change the source commit or
sync script instead. Sync replaces the copied source and invalidates `dist`; install and rebuild
afterward. If a new source ref drops a workspace dependency, remove its obsolete generated package
explicitly after reviewing the closure change.

T3 runs on Node 26. Upstream source exports and extensionless imports are not directly Node ESM
loadable. The generated Vite+ Pack configs produce bundled `.mjs` exports and `.d.mts` declarations;
workspace build dependencies keep packages ordered. Builds use the copied schemas, not Bun schema
regeneration. `dist` is ignored, so a fresh local checkout needs the build above before consuming the
packages. The CI dependency setup builds them after full-workspace installs, before parallel
verification; unrelated filtered release installs do not build this closure. Generated workspaces are excluded from T3 formatting and knip, and their vendor directories
from linting; integration configs and the sync script still follow T3 lint checks. Every copied
source tree has a T3 `effect-tsgo` typecheck task with bundler resolution.

`@repo/trace/node` includes a Bun-specific heap-snapshot helper. Building and typechecking that
subpath does not make that helper Node-compatible. `@repo/client` uses the portable `@repo/trace`
root; do not invoke the Bun-only helper from T3. Bun type declarations are build-time only.

The provider adapter spawns `lume protocol` bridges and drives them through the built `@repo/client`.
The lume replay fixtures run that client against recorded bridge frames, so a sync that changes the
wire contract fails them; re-record them as below (`vp run record:lume-replay` runs the same script).

## Re-record the lume replay fixtures

The recorder drives a real lume checkout against a disposable root and never touches your own lume
configuration, state or host. It creates a mode-0700 root under the temp directory, reads the
`OPENROUTER_API_KEY=` line of `~/.env` (or `--env-file <path>`) and writes it to that root's
credential vault. Run from `apps/server`:

```sh
T3_LUME_COMMAND=bun \
T3_LUME_ARGS='["--no-env-file","/path/to/lume/apps/coding-agent/src/main.ts"]' \
T3_LUME_CHECKOUT=/path/to/lume node scripts/record-lume-replay-fixture.ts --scenario simple
```

Scenarios that need lume settings, such as the background deadline, the failed turn's stall
timeout or the compaction threshold, get them in the root's `settings.json` from `SCENARIO_SETTINGS`.
The scrub replaces T3's runtime instructions wherever lume echoes them. It replays and asserts the
scrubbed transcript before writing it, and refuses to write one that contains the key or a bearer
token. On exit, even after a failure or interrupt, it removes the credential, runs
`host stop --force` for the root's supervisor and removes the root once lume confirms the
supervisor exited. If lume does not confirm it, the recorder fails and keeps the root, naming it
and the command that stops its supervisor.

## Default selection

lume has no host operation that reads or restores a Session's initial selection, so
`captureInitialSelection` and `restoreInitialSelection` in
`packages/provider-lume/src/server/initialSelection.ts` stand in for it. When T3 opens a Session it
captures the current preset/role pair, a model that overrides the pair's head, and the thinking
level, before any T3 write. **Default** restores them through `session.choose` and fails with lume's
reason instead of falling back. A Session T3 resumes or loads is captured as it runs at that moment,
which can include selections T3 or another client made earlier. The host operation replaces both
functions when lume ships it.
