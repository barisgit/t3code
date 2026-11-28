# Sync the lume client

These copies are lume code, not T3 Code's. They live on this fork's branch only; do not push them
to the upstream repository or open an upstream PR.

From the fork root:

```sh
vp run sync:lume-client /home/blaz/code/lume
# Or select an exact commit, tag, or branch:
vp run sync:lume-client /home/blaz/code/lume ddb72c68f5
vp i
vp run build:lume-client
vp test run --config vite.config.ts --dir packages/provider-lume
```

The default source is `/home/blaz/code/lume`, and the default ref is the checkout's local
`origin/main`. The script does not fetch. It resolves the ref once and exports that commit with
`git archive`, never copying working-tree changes. `packages/lume-source.json` records the resolved
commit and runtime workspace closure. Review that file and the lockfile together on each sync.

The script follows runtime, optional, and peer workspace dependencies from `@repo/session-client`;
it does not pull in lume's test or development toolchain. At `ddb72c68f5` the closure is
`@repo/data`, `@repo/fold`, `@repo/host-model`, `@repo/session-client`, `@repo/session-model`,
`@repo/transcript` and `@repo/wire`. The provider and its tests also import `@repo/wire/serve`,
`@repo/wire/testing` and `@repo/transcript/testing`; the sync fails if lume stops exporting them.

Each package lands in `packages/lume-<name>` and keeps its upstream `@repo/*` name so imports inside
the copied code stay intact. Only `src`, `schema`, and `schemas` are copied into each package's
`vendor` directory. Do not edit those copies or their generated manifests, tsconfigs, or Vite
configs: change the source commit or sync script instead. Sync replaces the copied source and
removes `dist`; install and rebuild afterward. If a new source ref drops a workspace dependency,
remove its obsolete generated package explicitly after reviewing the closure change.

T3 runs on Node 26. Upstream source exports and extensionless imports are not directly Node ESM
loadable. The generated Vite+ Pack configs produce bundled `.mjs` exports and `.d.mts` declarations;
workspace build dependencies keep packages ordered. `dist` is ignored, so a fresh local checkout
needs the build above before consuming the packages. The CI dependency setup builds them after
full-workspace installs, before parallel verification; unrelated filtered release installs do not
build this closure. Generated workspaces are excluded from T3 formatting and knip, and their vendor
directories from linting; integration configs and the sync script still follow T3 lint checks.

Each copied source tree has a typecheck task that runs `effect-tsgo tsc --noEmit` with bundler
resolution. It uses `tsc` rather than T3's usual `tsrs`, which reports a false implicit-any
(TS7031) in `@repo/session-client`'s `connect.ts`.

## How the provider reaches lume

The adapter keeps one reconnecting `createClient` link per provider instance. Each connection
attempt starts the configured executable with `commandArgs` (default `wire`, so `lu wire`) in the
server's working directory and the instance's filtered environment with `LUME_RUNTIME=host`, which
the wire relay needs, and frames its stdio with `@repo/wire`'s `streamConnection`
(`packages/provider-lume/src/server/stdio.ts`). An entry that does not answer `hello` within 30
seconds is closed and retried as unreachable; one that refuses the protocol version fails the link.
Closing a connection ends stdin and waits 3 seconds for the entry to exit; the spawner then sends
`SIGTERM` to its process group and `SIGKILL` 1 second later, even when the entry itself already
exited. lume's host supervisor runs detached from the entry and stays up.
The newest 2 KB of stderr appear only in the "lume is unreachable" error, never in logs.

A thread maps to one lume Session, opened with the checkout `{ folder }`, the thread's working
directory; with no `target` lume opens it on the host's own machine. The provider reads no live
Session catalog, which would still need a full checkout. The adapter watches the Session with the `transcript` fold and projects its turns onto T3 turn items.
Tests replace the stdio entry with an in-memory backend through the adapter's `connector` option
(`src/server/lumeHost.testkit.ts`).

The projection, by lume read:

| lume                                                          | T3 Code                                                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| A transcript turn T3 sent (by its send key)                   | The T3 turn that sent it                                                                |
| Another running turn, or a run linked to one by a late result | A `ProviderContinuationRequests` offer; the continuation turn adopts the run            |
| A run that reaches `held`                                     | The turn fails; the next send calls `recover("cancel")` first, as lume's ACP route does |
| A tool part with `yielded`                                    | Its tool item stays running past the turn's terminal                                    |
| A running tool part with `yielded`, and `detached` or not     | A `pendingBackgroundTasks` entry, `awaited` unless `detached`; Stop cancels its Call    |
| A wait part whose `wait.meta.kind` is `questions`             | A `user_input` runtime request; answers go to `complete`, a decline to `cancelCall`     |
| A tool part's `children`                                      | A subagent whose child thread shows the child's turns live, from its `transcript` watch |
| A `compaction` part, or a compact turn's result               | A `compaction` item                                                                     |

Waits of other schemas are logged once and not shown: lume's runtime policy asks no approvals, so
the approval capabilities stay off. The picker catalogue comes from `host.list({ topics:
["models"] })`, `roles.catalogue({})` for the presets, and `roles.catalogue({ preset })` for each
preset's roles, listed as `role:<preset>/<role>`; a choice is applied with `sessions.select`.
