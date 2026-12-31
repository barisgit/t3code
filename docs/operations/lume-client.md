# Sync the lume client

These copies are lume code, not T3 Code's. They live on this fork's branch only; do not push them
to the upstream repository or open an upstream PR.
Blaz decided that the vendored client copies stay in this public fork.

From the fork root:

```sh
vp run sync:lume-client ~/code/lume
# Or select an exact commit, tag, or branch:
vp run sync:lume-client ~/code/lume ddb72c68f5
vp i
vp run build:lume-client
vp test run packages/provider-lume
```

The default source is `~/code/lume`, and the default ref is the checkout's local
`origin/main`. The script does not fetch. It resolves the ref once and exports that commit with
`git archive`, never copying working-tree changes. `packages/lume-source.json` records the resolved
commit and runtime workspace closure. Review that file and the lockfile together on each sync.

The script follows runtime, optional, and peer workspace dependencies from `@repo/session-client`;
it does not pull in lume's test or development toolchain. At `00c291a176` the closure is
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
directory; with no `target` lume opens it on the host's own machine. When T3 names the native session
that delegated the thread, the Session opens with it as `parent`; if lume refuses that, it opens
without one. The provider reads no live
Session catalog, which would still need a full checkout. The adapter watches the Session with the `transcript` fold and projects its turns onto T3 turn items.
Tests replace the stdio entry with an in-memory backend through the adapter's `connector` option
(`src/server/lumeHost.testkit.ts`).

App text generation (`src/server/textGeneration.ts`) uses the same link: one `ai.generate` extension
call per request, with no Session. Each new Client gets a catalogue read, which asks
`extensions.describe()` whether the host serves that operation; when it does not, the snapshot says
`supportsTextGeneration: false` and T3's own selection passes lume over. A host that has not
answered yet is not passed over.

The projection, by lume read:

| lume                                                          | T3 Code                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A transcript turn T3 sent (by its send key)                   | The T3 turn that sent it                                                                   |
| Another running turn, or a run linked to one by a late result | A `ProviderContinuationRequests` offer; the continuation turn adopts the run               |
| A run that reaches `held`                                     | The turn waits for a resume, then fails; a Stop or the next send calls `recover("cancel")` |
| A settled tool part with `yielded`                            | The original tool item shows the recorded output and end time                              |
| A running tool part with `yielded`, and `detached` or not     | A `pendingBackgroundTasks` entry, `awaited` unless `detached`; Stop calls `session.stop`   |
| A wait part whose `wait.meta.kind` is `questions`             | A `user_input` runtime request; answers go to `complete`, a decline to `cancelCall`        |
| A tool part's `children`                                      | A subagent whose child thread shows the child's turns live, from its `transcript` watch    |
| A `compaction` part, or a compact turn's result               | A `compaction` item                                                                        |

Snapshots and the first child projection page to the beginning with `completeTranscript` (64 MiB retained-unit limit). An incomplete read fails rather than publishing a suffix. Subsequent live reads keep the bounded watch.
A snapshot resumes the current cursor on a separate watch and requires fresh catch-up. A
snapshot that cannot finish within 30 seconds fails explicitly instead of returning stale history.

Replay must catch up before projecting inputs: converted sessions append `input.presentation`
notes after the runs. Use `@repo/transcript` text ordinals and presentation for both opening input
and joined steers. A linked report belongs to the original tool, not a second message. An input
whose `from` is a Session the thread or one of its agents shows is that agent's message: it is
agent-authored, links the sender's thread, and leaves out the `context` lume wrote for the model.
Other source-labelled text is a notice. T3 marks sends with `t3:runtime:v1:` in the send key.
Without `context` beside the prompt, their last text part is runtime instructions, even when the
user sent only images. Steers use `t3:steer:v1:`. When a restarted adapter adopts a running
turn, both keys identify inputs T3 already displayed. Conversation snapshots still include them once. Older unmarked messages keep
all text: a literal runtime block is not proof of its origin.

When `extensions.describe()` says `promptContext`, T3 sends `{ prompt, context }`: the prompt is what
the sender wrote, and what T3 adds for the model is the context, as plain text that lume frames. The
server gives both forms of each message (`text` and `separated`), and a host without support gets
`text` with the runtime instructions as before. The standing text (runtime info, workspace folders,
pull request linking) opens the context of the first message of a Session. `standingContext.ts`
reads the Session's history to see whether lume still has it: T3 sends it again when it changed,
when a compaction dropped the message that carried it, when no answer to that message shows yet, and
when the history cannot be read.

A send key is derived from the run attempt and its message, so sending again after a crash returns
lume's first input. `resumeThread` gets the turns T3 cut off (`storedTurns`) and finds their runs by
the stored native turn id or by that key. A run that ended meanwhile is projected onto the cut turn,
once: stored items that already show it are passed over. The restart continuation adopts a run that
still runs or waits in the inbox, ends with the outcome of one that ended, and sends its own message
only when lume has neither. A run T3 showed before a cut is offered again under a new wake id, which
names the attempt that showed it, because T3 drops a message id it has seen.

The adapter declares `workOutlivesServer`, since lume's host does not end with T3's server. T3 then
stores no background work as cancelled when it stops, and tells the model of none. After a restart
it loads the thread's session if the thread lists background work or shows an agent still open
(`reattachOutlivingWork`), again with growing waits while lume does not answer, and a Stop does so
first if the session is not live (`reattach`). `storedTurns` includes the turns such work belongs
to; the first projection shows how it stands and publishes the thread's list again. A run that
started and ended meanwhile, after the newest one T3 stored, is offered as a wake. A question lume
waits on does not keep a cut run from its restart continuation, which adopts the run and asks again.

A Stop of a running turn aborts its input's run, and the terminal event says `childTurnsContinue`
when work is left, so T3 keeps following it. This relies on lume's abort leaving released Calls and
children running. A Stop once the turn ended calls `session.stop`, and an agent's Stop calls it on
the child Session alone (`stopSubagent`).

Waits of other schemas are logged once and not shown: lume's runtime policy asks no approvals, so
the approval capabilities stay off. The picker catalogue comes from `host.list({ topics:
["models"] })`, `roles.catalogue({})` for the presets, and `roles.catalogue({ preset })` for each
preset's parentless roles. T3 keeps the `default` slug for Auto. The adapter sends preset, role,
model and thinking together with `sessions.select`; selecting a role or preset without a model
restores its model chain. Old `role:` and `preset:` model slugs are read as options on Auto.
