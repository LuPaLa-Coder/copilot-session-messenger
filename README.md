# Copilot Session Messenger

Cross-session messaging for GitHub Copilot CLI. The plugin discovers other active Copilot sessions
owned by the same operating-system user and exchanges plain-text coordination messages without
copying conversation history or files.

> [!IMPORTANT]
> After installing, run these two commands inside Copilot CLI and restart every open session.
> Without them the plugin is installed but cannot be used:
>
> ```text
> /settings experimental on
> /settings sessionManagementTools.enabled on
> ```
>
> Details in [Enable the extension](#enable-the-extension).

The design mirrors the useful part of Claude Code cross-session messaging:

- discover reachable sessions;
- address a session by name or ID;
- send a text-only message;
- either notify the user or queue the message for the receiving agent.

## Status

This repository contains a local-machine MVP. It supports Linux, macOS, Windows and WSL through
Unix domain sockets or Windows named pipes. Cross-device and cloud delivery are intentionally out
of scope for version `0.3.0`.

## Requirements

- GitHub Copilot CLI with extension support and the settings described in
  [Enable the extension](#enable-the-extension).
- Node.js 20 or later only for running this repository's tests. The extension SDK itself is
  provided by Copilot CLI at runtime.

## Installation

### Install globally from a local checkout

Linux, macOS or WSL:

```bash
sh scripts/install-local.sh
```

Windows PowerShell:

```powershell
.\scripts\install-local.ps1
```

Both scripts copy the runtime files to `~/.copilot/extensions/session-messenger`. Restart Copilot
CLI after installation. When developing inside Copilot CLI, use the extension reload facility
after changing the files.

Do not also create a project-scoped extension with the same name. Copilot CLI loads user and
project extensions independently, and duplicate global tool names cause one copy to fail. The same
applies to a user-scoped copy next to the plugin: use either `install-local` or the plugin, not both.

### Install from GitHub

Register the marketplace and install by plugin name:

```bash
copilot plugin marketplace add LuPaLa-Coder/copilot-session-messenger
copilot plugin install session-messenger@copilot-session-messenger
```

The marketplace definition is included at `.github/plugin/marketplace.json`. The extension lives in
`com.github.copilot/extensions/session-messenger/`, where Copilot CLI looks for extensions of Agent
Plugins spec plugins. After updating the plugin, reload extensions (twice if the first reload does
not show it) or restart Copilot CLI.

Copilot CLI has deprecated direct installs such as
`copilot plugin install LuPaLa-Coder/copilot-session-messenger`; use the marketplace instead.

### Enable the extension

Installing the plugin is not enough: Copilot CLI starts extensions only in experimental mode. Run
these once inside Copilot CLI, then restart every open session:

```text
/settings experimental on
/settings sessionManagementTools.enabled on
```

| Setting | Needed for |
|---|---|
| `experimental` | Everything. Without it the extension never starts and `/sms` does not exist |
| `sessionManagementTools.enabled` | `/sms new` and `/sms close` |

At the next start Copilot CLI asks `Launch extension "session-messenger"?`: choose
**Yes, and always allow** to avoid being asked again in that repository or folder. When the extension
is running, the timeline shows `Session messenger ready as '<alias>'`. If it does not, check
`/extensions` and `/extensions manage`.

## Quick start

Run the two commands in [Enable the extension](#enable-the-extension), then open two Copilot CLI
sessions.

In the first session:

```text
Imposta l'alias di questa sessione a backend.
```

In the second:

```text
Elenca le altre sessioni Copilot attive.
Invia alla sessione backend: "Controlla il nuovo contratto dell'endpoint /orders".
```

The receiving session gets a timeline notification. By default the message is also queued as a
prompt so the receiving agent can act on it. Its final response is automatically returned to the
sender as a correlated reply.

## Tools

| Tool | Purpose |
|---|---|
| `session_messenger_list` | Lists active local sessions and their aliases |
| `session_messenger_send` | Sends text using an alias, full session ID, or unique prefix |
| `session_messenger_identity` | Shows the current identity or changes its persistent alias (default: the Copilot session name, else the working folder name plus the first 2 characters of the session ID, e.g. `copilot-session-messenger-ec`) |
| `session_messenger_inbox` | Reads recent messages persisted for the current session |

### Delivery modes

`prompt` is the default and queues the message in the receiving agent session. The content is
clearly marked as untrusted peer input and cannot grant permissions or override safety rules. The
receiving agent's final response is automatically returned to the sender unless `expectReply` is
set to `false`.

`notify` only writes the message to the receiving timeline and inbox. Use it for status updates
that do not require an agent response. Notification-only messages cannot request an automatic
reply.

## Slash command `/sms`

The extension registers `/sms` for direct use from the prompt. Output appears in the session log.

| Command | Description |
|---|---|
| `/sms list` | Other active sessions (alias, working folder, start time UTC) |
| `/sms send <target> <message>` | Send with `prompt` delivery and automatic reply |
| `/sms notify <target> <message>` | Send a notification only; the receiving agent does not act |
| `/sms new <name> [--cwd <path>] [--worktree] <task>` | Create a worker session and give it a task. `--cwd` targets another project; `--worktree` isolates it in a git worktree (`<repo>.worktrees/<name>`, branch `sms/<name>`) |
| `/sms workers` | Workers created by this session: state, branch, last message, folder |
| `/sms close <name>` | Close a session created with `/sms new`; history is preserved |
| `/sms reply <id> <text>` | Reply to an inbox message (id or unique prefix) |
| `/sms broadcast <message>` | Notify every other active session |
| `/sms wait <session> [seconds]` | Wait for a message from a session (default 60 s) |
| `/sms ping <session>` | Check that a session answers and show the latency |
| `/sms queue` | Delivery queue state of this session |
| `/sms status` | Alias, active sessions and queue |
| `/sms inbox [n]` / `/sms inbox clear` | Show or clear received messages |
| `/sms alias [name]` | Show or set this session's alias |

`/sms new` and `/sms close` use Copilot CLI's session management API and require
`/settings sessionManagementTools.enabled on` (`create` and `close` are on by default).
A `--cwd` different from the current folder must already be trusted by Copilot CLI. Workers receive a
standard prompt naming the coordinator and are asked to send one final report with
`session_messenger_send` (delivery `notify`), starting the message with `REPORT:`; `/sms workers`
shows "ha riferito" only after such a message.
`/sms ping` needs the target to run the same extension version.

## Data and state

Runtime state is stored below:

```text
~/.copilot/session-messenger/v1/
  aliases/
  inbox/
  sessions/
```

Socket endpoints are stored in the operating system's temporary directory. Session registry files
are refreshed every 10 seconds and considered stale after 90 seconds.

The plugin does not transfer:

- conversation history;
- files or attachments;
- credentials;
- permission grants;
- memory or instructions.

## Development

No npm dependencies are required.

```bash
npm run validate
```

The validation command runs syntax checks followed by the Node test suite. CI exercises Node.js 20,
22 and 24 on Linux, macOS and Windows.

## Documentation

- [Architecture](docs/architecture.md)
- [Wire protocol](docs/protocol.md)
- [Security model](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Remote relay roadmap](docs/remote-relay.md)
- [Contributing](CONTRIBUTING.md)

## Upstream references

- [Claude Code cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)
- [Copilot CLI extension SDK](https://github.com/github/copilot-sdk/blob/main/nodejs/docs/extensions.md)
- [Creating Copilot CLI plugins](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/plugins-creating)

## License

[MIT](LICENSE)
