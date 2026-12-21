# Changelog

All notable changes are documented in this file.

## [Unreleased]

## [0.3.0] - 2026-12-21

### Added

- `/sms` slash command: `list`, `send`, `notify`, `new`, `close`, `reply`, `broadcast`, `wait`, `ping`, `queue`, `status`, `inbox [clear]`, `alias`.
- `/sms new` options `--cwd` and `--worktree`, a standard worker prompt with reporting instructions, and `/sms workers`.
- `ping` protocol request (authenticated, not stored in the inbox), `clearInbox` and `waitForMessage` in the core.

### Fixed

- Plugin installation now loads the extension: it moved to `com.github.copilot/extensions/session-messenger/`, the only location Copilot CLI reads for Agent Plugins spec plugins; the unused `extensions` field was removed from `plugin.json`. The local install scripts copy from the new path.
- `/sms workers` marks a worker as reported only after a message starting with `REPORT:` (the worker prompt asks for it); progress notes no longer count; "Report:" and "Report <worker>:" (also in bold or quoted) are accepted, other progress notes are not.
- `/sms new` reserves the worker name atomically (no duplicate on concurrent calls) and rolls back a freshly created worktree and branch when session creation fails; a pre-existing branch is kept.
- Automatic reply truncation no longer splits multibyte characters.
- `/sms` arguments (`send`, `reply`, `close`, `wait`, `ping`) accept quoted values like `/sms new`.
- Worker prompt falls back to `send_session_message` when `session_messenger_send` is not callable.

- Sends retry up to three times with backoff on transient failures (timeout, refused connection, reset), re-resolving the target's endpoint and token; retries are idempotent through the message ID.
- Connect/response timeout raised to 5 s; registry staleness TTL raised to 90 s to tolerate stalled event loops.
- Receiver sockets time out after 10 s, handle server errors without crashing, and serialize inbox writes.
- Heartbeat no longer overlaps, recreates its directory, and cleans up temporary files; Windows rename races are retried.

## [0.2.2] - 2026-10-12

### Changed

- `session_messenger_list` instructs the agent to always show sessions as a table (alias, working folder, start time).

## [0.2.1] - 2026-10-12

### Changed

- Default alias is now the working folder name plus the first 2 characters of the session ID.

### Fixed

- Unix socket path too long on macOS: the default socket directory now lives under `/tmp`.

## [0.2.0] - 2026-10-07

### Added

- Automatic relay of the receiving agent's final response to the originating session.
- Message/reply correlation through `kind` and `replyToMessageId`.
- Configurable `expectReply` behavior for prompt deliveries.

### Changed

- Initial sends are acknowledged after persistence while agent processing continues asynchronously.
- Automatic replies use notification delivery and cannot request another reply.
- Development installation uses only the user-scoped extension to avoid duplicate tool collisions.
- Default aliases are now short (`ses-` plus the first 4 characters of the session ID).

## [0.1.0] - 2026-10-07

### Added

- Local discovery of active Copilot CLI sessions.
- Persistent aliases and inboxes.
- Authenticated Unix-socket and Windows named-pipe delivery.
- `prompt` and `notify` delivery modes.
- Heartbeats and stale-session cleanup.
- Copilot plugin and marketplace manifests.
- Dependency-free Node.js test suite and cross-platform CI.
- Architecture, protocol, security, troubleshooting and remote-relay documentation.
