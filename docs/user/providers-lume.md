# lume

T3 Code launches your installed lume CLI as `lu acp`. Install and configure lume on the machine
running the T3 Code server, including its model login, before enabling the provider.

## Connect lume

1. Check that `lu --version` works on the server's machine.
2. Open **Settings → Providers**, choose **Add provider → Show more → lume**, and enable it.
3. If `lu` is not on the server's `PATH`, set **Executable path** to the installed executable or
   a quiet wrapper. A wrapper's standard output must contain only ACP protocol frames.

T3 Code adds `acp` automatically. **Arguments** adds literal arguments after it, one per row;
leave it empty for the usual launch. Do not add a second `acp` argument.

A workspace must already be trusted in lume. To allow lume to record trust for every workspace
T3 Code selects, explicitly add `--trust-workspace` to **Arguments**. This is not limited to the
CLI process's starting directory.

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

Form questions about the task are separate from tool permissions. They require lume's attention
extension; `--no-config` disables it.

## Session features

The connection supports text and reasoning streams, tool activity, context usage, session titles,
slash commands, and form questions. lume supports loading, resuming,
forking the current session head, and closing an attachment. Closing does not delete its history.
T3 Code injects its MCP tools into the session; lume owns tool execution.

T3 Code does not expose lume-specific subagent, plan, preset, or role interfaces. The plan toggle,
fork-from-turn, and conversation rollback are unavailable. Selecting an opaque entry advertised in
lume's model config can select a preset/role pair rather than just a model. The model picker offers
**Default** and your configured custom models; it does not discover lume's live model or effort
choices. Custom model IDs must match a choice lume offers in the session. **Default** restores
the selection lume reported when this session was created or loaded, not the most recently selected
model. If its config option or original choice is gone, or lume refuses the change, the turn fails
with the reason instead of continuing on another selection.

Application text generation, including commit messages and pull request text, uses another provider.
Updates and login are managed outside T3 Code.

See [provider setup](./install.md#providers) and [Permission modes](./permission-modes.md).
