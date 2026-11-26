# lume

T3 Code connects to your installed lume CLI and works with lume sessions directly. Install and
configure lume on the machine running the T3 Code server, including its model login, before
enabling the provider.

## Connect lume

1. Check that `lu --version` works on the server's machine.
2. Open **Settings → Providers**, choose **Add provider → Show more → lume**, and enable it.
3. If `lu` is not on the server's `PATH`, set **Executable path** to the installed executable or
   a quiet wrapper. A wrapper must pass standard input and output through unchanged.

T3 Code starts lume's stdio entry (`lu serve --stdio`) and keeps one connection per provider
instance, reconnecting when it drops. Each thread opens a lume session in the thread's workspace.

Use the provider's **Environment variables** for CLI process overrides. Configure model credentials
through lume itself. T3 Code removes inherited API keys for lume's built-in model providers from
the CLI's environment, but an existing lume host retains its own environment and saved login.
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

The model picker offers **lume default** and your custom models. **lume default** sends the message
without a model, so lume runs the session's current selection. Any other model is sent with the
message, and lume switches the session to it.

## Session features

- Streamed answers, live reasoning and tool calls, shown with T3 Code's built-in cards. Tool output
  appears when the call finishes.
- **Stop** withdraws a message lume has not started, and stops a running turn.
- Messages sent while lume works are steered into the running turn.
- Threads reopen the same lume session after T3 Code restarts.
- A turn that fails in lume fails in the thread with lume's reason, and the thread stays usable.
- If the connection to lume drops, T3 Code reconnects and the running turn continues where lume
  is; the turn fails only when lume cannot be reached again.
- Token usage shows what lume recorded for each turn.
- T3 Code offers its MCP tools to the session; lume owns tool execution.

Questions, subagents, compaction items, and work lume starts without a T3 Code turn are not shown.
Conversation rollback, forking, and the plan toggle are unavailable. Closing a thread detaches from
its lume session without deleting its history or stopping lume.

Application text generation, including commit messages and pull request text, uses another provider.
Updates and login are managed outside T3 Code.

See [provider setup](./install.md#providers) and [Permission modes](./permission-modes.md).
