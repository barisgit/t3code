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
vp test run packages/provider-lume/src/server/nativeClient.test.ts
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

The provider's native-client test imports the built client and its testing exports, negotiates an
in-memory connection, attaches a session, sends a message, and closes. The provider adapter itself
continues to use ACP; this sync does not choose a native host bootstrap or transport.
