# lume

T3 Code connects to your installed lume CLI and works with lume sessions directly. Install and
configure lume on the machine running the T3 Code server, including its model login, before
enabling the provider.

## Connect lume

1. Check that `lu --version` works on the server's machine.
2. Open **Settings → Providers**, choose **Add provider → Show more → lume**, and enable it.
3. If `lu` is not on the server's `PATH`, set **Executable path** to the installed executable or
   a quiet wrapper. A wrapper must pass standard input and output through unchanged.
4. Under the provider's **Environment variables**, set `LUME_RUNTIME=host`. `lu wire` runs only on
   lume's host composition; without it `lu` does not know the command and exits.

T3 Code starts lume's stdio entry (`lu wire`) and keeps one connection per provider instance,
reconnecting when it drops. `lu wire` reaches the running lume host, starting one when none runs,
and relays the Session protocol over standard input and output; sessions outlive the relay. Each
thread opens a lume session in the thread's workspace.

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

The model picker offers **lume default**, the presets, roles and models your lume host lists (read
when a thread opens), and your custom models. Presets are tagged as such; each role is listed once
per preset and tagged with it (`work role`), and choosing it applies that preset too. A model offers
the thinking levels lume reports for it; a preset or role offers those of the model it starts
with. T3 Code applies a choice to the session before the next message, and only when it changed.
**lume default** restores what the session ran before T3 Code first chose for it, except that a
session that ran without a preset keeps the preset chosen since: lume cannot clear a preset yet.

## Session features

- Streamed answers, live reasoning and tool calls. lume's `bash` shows as a command card, `edit`
  and `write` as file changes with the text before and after, and `call_mcp` as the named server's
  MCP tool; other tools show as generic tool cards. Tool output appears when the call finishes.
- **Stop** withdraws a message lume has not started, and stops a running turn.
- Messages sent while lume works are steered into the running turn.
- Threads reopen the same lume session after T3 Code restarts.
- A turn that fails in lume fails in the thread with lume's reason, and the thread stays usable.
- If the connection to lume drops, T3 Code reconnects and the running turn continues where lume
  is; the turn fails only when lume cannot be reached again.
- Token usage shows what lume recorded for each turn.
- T3 Code offers its MCP tools to the session; lume owns tool execution.
- Questions lume's `ask` tool opens appear as T3 Code question forms. Answering sends the answers
  to lume; dismissing cancels the question. After T3 Code restarts, a question lume still holds
  can only be dismissed in T3 Code: lume keeps waiting, and the question returns once the thread
  next connects to lume. Answer it to close it in lume.
- A tool call lume moves to the background keeps its card running after the turn ends, and the
  thread shows pending work until it finishes.
- Agents a tool starts appear as subagents with their own thread, prompt and result.
- Compactions appear as compaction items.
- Work lume starts without a T3 Code message (a background result arriving, an answered question,
  another client's message or compaction) continues the thread as a new turn.
- If lume holds a run for recovery (for example after lume restarted mid-turn), the turn fails
  with that reason. Your next message cancels the held run and then runs; resume it from another
  lume client instead if you need it.

Approval requests and extension views are not shown. Conversation rollback, forking, and the plan
toggle are unavailable. Closing a thread detaches from its lume session without deleting its
history or stopping lume.

Application text generation, including commit messages and pull request text, uses another provider.
Updates and login are managed outside T3 Code.

See [provider setup](./install.md#providers) and [Permission modes](./permission-modes.md).
