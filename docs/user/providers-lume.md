# lume

T3 Code connects to your installed lume CLI and works with lume sessions directly. Install and
configure lume on the machine running the T3 Code server, including its model login, before
enabling the provider.

## Connect lume

1. Check that `lu --version` works on the server's machine.
2. Open **Settings → Providers**, choose **Add provider → Show more → lume**, and enable it.
3. If `lu` is not on the server's `PATH`, set **Executable path** to the installed executable or
   a quiet wrapper. A wrapper must pass standard input and output through unchanged.

T3 Code starts lume's stdio entry (`lu wire`, with `LUME_RUNTIME=host`) and keeps one connection
per provider instance, reconnecting when it drops. `lu wire` reaches the running lume host,
starting one when none runs, and relays the Session protocol over standard input and output;
sessions outlive the relay. Each thread opens a lume session in the thread's workspace.

Use the provider's **Environment variables** for CLI process overrides. Configure model credentials
through lume itself. T3 Code removes inherited API keys for lume's built-in model providers from
the CLI's environment; a key you set in the provider's environment variables is your explicit
choice and is passed on. An existing lume host retains its own environment and saved login.
Changing T3's environment overrides does not replace that host's credentials or billing account.

All lume instances and other clients using the same lume roots share that host and login; adding
an instance does not create an isolated account. Binary availability does not confirm model
sign-in, so authentication is reported as unknown. Provider status checks run only `--version`;
they do not open sessions or start MCP servers.

## Permissions

lume does not ask T3 Code for tool permissions. Only **Full access** is offered. Threads stored
with another mode, managed ceilings below Full access, and explicit approval or sandbox overrides
are rejected before opening or continuing a session. Choose another provider when you need T3 Code
to supervise tools. Rejecting a later operation does not stop work lume already has running.

## Models

The picker lists the host’s models, presets, roles and thinking levels before the first message.
A draft previews what lume would open without creating a session. Only your edits go with the first
message. **Auto (Astra)** means the role currently selects Astra; **Astra** means you pinned it.
Choose **Auto** in Models to follow the role again, or in Thinking to clear only the level override.
Both keep the current role and preset. The preview and resets require the matching host and client.

For an existing session, the picker follows what lume has selected for the next turn, including
changes from other clients. It does not show the fallback model that happened to answer last.
Choosing **Thinking → high** changes only the level. Choosing a preset lets lume select its root
role. Opening a thread, reconnecting and sending a message do not reapply previous choices.
A model, preset, role or thinking level picked elsewhere, such as in the mobile app or for a switch
back to lume, goes with the next message, once. Picking **Auto** that way leaves the session's
current choice. If lume refuses a pick, that message fails with lume's reason and the next one
runs on the session's current choice.

## Session features

- In a multi-folder project, T3 Code tells lume which folders belong to the project. The thread
  stays in its primary checkout. Listing other folders does not grant extra file permissions.
  lume loads project skills only from the primary checkout, so `/` does not list those of the
  other folders.
- Images go directly to lume, including when you steer a running turn. A model without image input
  receives a notice instead of the image. Images that do not fit in the message and other
  attachments are listed by their saved paths.
- Streamed answers, live reasoning and tool calls. lume's `bash` shows as a command card, `edit`
  and `write` as file changes with the text before and after, and `call_mcp` as the named server's
  MCP tool; other tools show as generic tool cards. A command shows its output while it runs, also
  in the background and in a subagent; other tools show theirs when they finish.
- **Stop** withdraws a message lume has not started, and stops a running turn. A Stop lume cannot
  take yet, such as while the connection is down, is applied once it can.
- After **Stop**, **Resume** asks the same lume session to “Continue where you left off.”
  T3 Code shows **Resumed thread** instead of another user message. This starts a new turn;
  it does not restart a cancelled command or discard a run held for recovery.
- Messages sent while lume works are steered into the running turn. One lume did not take is queued
  as the next message.
- Threads reopen the same lume session after T3 Code restarts, and when you switch back to lume
  from another provider; lume then receives what happened in between with your next message.
- lume keeps working while T3 Code is closed. With
  [Continue threads after restarts](./updating.md#continue-threads-after-restarts) on, T3 Code goes
  on showing a run that still works when it starts again, and Stop and steering reach it. With it
  off, what the run did appears before your next message. What a run finished meanwhile appears on
  the turn that started it. T3 Code asks lume to continue only when lume has nothing of that turn;
  if it cannot reach lume to find out, the turn fails and nothing is sent.
- A lume subagent T3 Code starts for a lume thread opens as a child of that thread's session, when
  the lume host allows it.
- A turn that fails in lume fails in the thread with lume's reason, and the thread stays usable.
- If the connection to lume drops, T3 Code reconnects and the running turn continues where lume
  is; the turn fails only when lume cannot be reached again.
- Token usage shows what lume recorded for each turn. The **Limits** page shows each lume account
  once, with every machine that uses it and the latest reading. Claude and Codex subscriptions are
  in the Claude and Codex sections, as one block with T3 Code's own login when it is the same
  account; other services have a section each, such as **lume · OpenRouter**. Accounts that share an
  email but have different plans stay separate. Accounts that never reported a limit aren't listed,
  and neither are accounts that are signed out or need to sign in again.
- The names you give accounts in lume show on the **Limits** page, also on a block shared with T3
  Code's own login unless you named that login in T3 Code. If machines use different names for one
  account, the first in alphabetical order shows. A name that contains an email address never shows.
- `/usage-limits` in a lume thread lists that instance's own accounts. Email addresses are masked,
  and numbers such as **Codex 1** and **Codex 2** match each login to its notices. Missing readings
  are unavailable, not zero usage. A blocked window without a percentage appears as a notice.
  T3 Code reads them again when it reconnects to lume; use **Refresh limits** after a failed read.
  T3 Code does not choose an account based on the selected model.
- T3 Code offers its MCP tools and the servers from [**Settings → Tools**](./tools.md) to the
  session, beside the servers lume loads from its own settings; lume owns tool execution. A changed
  server reaches the session with your next message.
- lume refuses a server whose name its own settings already use, one with an `env://` or `file://`
  value, and one that sends headers over plain HTTP to another machine. The thread runs without
  that server and shows a warning that says why. The session has these servers only while T3 Code
  is connected, and agents lume starts itself do not get them.
- Questions lume's `ask` tool opens appear as T3 Code question forms. Answering sends the answers
  to lume; dismissing cancels the question. After T3 Code restarts, a running turn that goes on
  shows its question again to answer. When the turn does not go on, the question can only be
  dismissed in T3 Code: lume keeps waiting, and the question returns once the thread next connects
  to lume. Answer it to close it in lume.
- A tool call lume moves to the background keeps its card running after the turn ends and is
  listed as background work: the thread shows Waiting until it finishes. A service (`bash` with
  `service`, such as a dev server) is listed too but leaves the thread Completed.
- Stopping a reply ends that reply only: background work and agents go on. Stop on the background
  work then ends all of it, and an agent's own Stop ends that agent. An agent with T3 Code's tools
  can stop one running command and leave the rest going, if you ask it to; a subagent's command
  stops only with its subagent.
- Stop during a lume reply also ends work another provider left on the thread, by that provider's
  rules. Stop during another provider's reply also ends work lume left on it.
- Background work goes on while T3 Code is closed. When T3 Code starts again, the thread still lists
  what runs and Stop reaches it; work that ended meanwhile leaves the list, and its result appears
  on its card. Agents still at work show their progress again. If lume does not answer yet, T3 Code
  keeps trying for about four minutes, then connects with your next message.
- What lume answers to that work while the thread is on another provider appears once the thread is
  back on lume.
- Agents a tool starts appear as subagents with their own thread, prompt and result. A delegated
  task appears as the opening prompt from the parent agent. Background results stay on
  their tool cards, and extension messages identify their source.
- A subagent stays running while it waits for its own background work, and runs again when its
  parent gives it another task. A question it asks appears on the parent thread under its name, and
  its card shows Waiting until you answer.
- Typing `/` lists `/compact [what to keep in view]`, which runs lume's own compaction, and
  `/skill:<name> [arguments]` for your user and project skills, even before the first message.
  Older lume hosts list only user skills, but you can still type a project skill. The thread’s role
  decides which skills you can use.
- A manual compaction shows one result with the token counts. Lume cannot stop just a compaction.
  Wait for it to finish or stop all work in the Session.
- Work lume starts without a T3 Code message (a background result arriving, an answered question,
  another client's message or compaction) continues the thread as a new turn.
- If lume holds a run for recovery (for example after lume restarted mid-turn), the turn waits for
  lume to resume it, and Stop cancels it. The turn fails with that reason when lume says a person
  must decide, or still holds the run after about 30 seconds. Your next message then cancels the
  held run; if another lume client resumes it instead, the rest continues the thread as a new turn.

lume sessions do not use the session environment, such as your GitHub login, that T3 Code gives
other providers' agents yet.

Approval requests and extension views are not shown. Conversation rollback, forking, and the plan
toggle are unavailable. Closing a thread detaches from its lume session without deleting its
history or stopping lume.

## Text generation

Choose a lume model under **Settings → Threads → Text generation model** to have lume write thread
titles, branch names, commit messages, pull request text and voice transcript cleanup. Each request
is one model call through the running lume host, on its login. It opens no lume session and runs no
agent. **Auto** uses the model and level lume would open a new session with; pick a small model to
make this faster and cheaper. T3 Code also uses lume's **Auto** when the chosen provider cannot
write text and no other provider is ready. Attached images are sent with the request; one that does
not fit is only described.

This needs a lume version with the `ai` extension, turned on. Without it, T3 Code leaves lume out of
the text generation pickers and uses another provider that is ready. T3 Code checks again each time
it reconnects to lume, for example after lume restarts for an update. Review guides need a provider
that can read a checkout, so lume does not write them.

Updates and login are managed outside T3 Code.

See [provider setup](./install.md#providers) and [Permission modes](./permission-modes.md).
