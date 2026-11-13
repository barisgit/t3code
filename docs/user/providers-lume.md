# lume

T3 Code connects to your installed lume CLI and works with lume sessions directly. Install and
configure lume on the machine running the T3 Code server, including its model login, before
enabling the provider.

## Connect lume

1. Check that `lu --version` works on the server's machine.
2. Open **Settings → Providers**, choose **Add provider → Show more → lume**, and enable it.
3. If `lu` is not on the server's `PATH`, set **Executable path** to the installed executable or
   a quiet wrapper. A wrapper must pass standard input and output through unchanged.

**Arguments** adds literal arguments before T3 Code's own, one per row; leave it empty for the
usual launch.

lume runs a session only in a workspace it trusts. Trust the workspace in lume, or turn on
**Trust workspaces** in the instance's settings to let lume trust every workspace T3 Code opens.
A trusted workspace can load its own lume configuration, extensions and MCP servers.

Use the provider's **Environment variables** for CLI process overrides. Configure model credentials
through lume itself. T3 Code removes inherited API keys for lume's built-in model providers from
the CLI's environment, but an existing lume host retains its own environment and saved login.
Changing T3's environment overrides does not replace that host's credentials or billing account.
If the CLI starts a new host, that host inherits its environment.

All lume instances and other clients using the same lume roots share that host and login; adding
an instance does not create an isolated account. Binary availability does not confirm model
sign-in, so authentication is reported as unknown. Provider status checks run only `--version`;
they do not open sessions or start MCP servers.

## Permissions

lume does not ask T3 Code for tool permissions. Only **Full access** is offered. Threads stored
with another mode, managed ceilings below Full access, and explicit approval or sandbox overrides
are rejected before opening or continuing a session. Choose another provider when you need T3 Code
to supervise tools. Rejecting a later operation does not stop work lume already has running.

## Models, roles and thinking

Once a thread's session is open, the model picker lists what that session offers: lume's
preset and role pairs (such as `default / main`), its models, and the thinking levels of the
current model. Before any session is open, the picker offers **lume default** and your custom
models.

**lume default** returns the session to the selection it had when T3 Code opened it, including
its thinking level. For a session T3 Code resumes, that is the selection the session was running
when T3 Code reconnected. If that preset, role or model is no longer available, or lume refuses
the change, the turn fails with the reason instead of continuing on another selection.

## Session features

- Streamed answers, reasoning and tool activity, including live tool output.
- **Stop** ends the running turn, also right after you send.
- Messages sent while lume works are steered into the running turn. A steer that arrives as the
  turn ends runs as the next turn. Messages you queue in T3 Code run after the current turn.
- Threads resume after T3 Code restarts, continuing the same lume session, including a turn lume
  is still running and its tool activity.
- Work lume starts without a T3 Code turn appears in the thread: commands that finish in the
  background, answers to questions, and activity from another client on the same session.
- A thread stays busy while background commands or subagents still run, even after the turn ends.
- Subagents lume starts appear as their own threads under the turn that started them.
- Compaction appears as an item in the thread, including a compaction lume could not complete.
- A turn that fails in lume fails in the thread with lume's reason, and the thread stays usable.
  A turn stopped by a model quota shows as a usage limit with its reset time when lume reports
  one.
- If T3 Code loses its connection to lume, the running turn fails with that reason, open questions
  expire, and background commands stop showing as running. lume keeps working; when T3 Code
  reconnects, the thread shows the turn lume is still running and reopens its open questions.
- Context usage shows the latest step against the model's context window. Token and cost totals
  can be incomplete.
- T3 Code offers its MCP tools to the session; lume owns tool execution.

Form questions from lume appear as questions in the thread. They stay open after the turn ends,
and you can answer or decline them; lume continues with your answer in a new turn. Form questions
require lume's attention extension; `--no-config` disables it.

Conversation rollback, forking, and the plan toggle are unavailable. Closing a thread detaches from
its lume session without deleting its history or stopping lume.

Application text generation, including commit messages and pull request text, uses another provider.
Updates and login are managed outside T3 Code.

See [provider setup](./install.md#providers) and [Permission modes](./permission-modes.md).
