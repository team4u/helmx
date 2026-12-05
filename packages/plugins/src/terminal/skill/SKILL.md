---
name: terminal
description: Use when creating, inspecting, driving, waiting on, or handing off persistent cross-node tmux terminals and interactive CLI agents (shell, agy, claude, codex, or custom presets) via builtin:terminal actions.
managedByPlugin: builtin:terminal
---

# Persistent Cross-Node Terminals (`builtin:terminal`)

Use `builtin:terminal` to launch and orchestrate long-lived interactive PTY terminals on local or remote POSIX compute nodes (`Linux`, `macOS`, `WSL2`). Sessions run inside an isolated per-Hub `tmux -L helmx-<ownerId>` server so running shells and CLI agents (`agy`, `claude`, `codex`, etc.) survive browser disconnects, Hub restarts, and node daemon upgrades.

## When to Use `builtin:terminal` vs `bash`

- **Use `bash`** for quick, non-interactive one-shot commands.
- **Use `builtin:terminal`** when running interactive TUI CLI agents (`agy`, `claude`, `codex`), long-running dev servers/REPLs, or tasks that may pause for human approval in the Web terminal UI.

## Public Actions (`run_action`, Action-First)

Inside Agent turns, always call `run_action({ actionId, input })` (or `run_action({ actionId, describe: true })` to inspect full JSON Schemas) — never shell out to `helmx terminal` via `bash`. Equivalent `helmx terminal <subcmd>` CLI commands are for human terminals or external scripts:

- `builtin:terminal.probe_node` (`{ nodeId, refresh? }`) — check whether a node supports persistent terminals (`tmux >= 3.0`), detect tmux capabilities, and list which preset binaries (`agy`, `claude`, `codex`, custom) are installed on `PATH`.
- `builtin:terminal.list` (`{ nodeId?, conversationId? }`) — list active terminals with three-axis runtime status (`processState`, `agentSignal`, `unreadAttention`, `attachedClients`, `nodeOnline`).
- `builtin:terminal.create` (`{ nodeId, cwd, presetId?, title?, command?, args?, env?, requestId?, conversationId? }`) — create a persistent terminal. Pass a deterministic `requestId` on retries so a timeout retry never spawns a duplicate CLI session.
- `builtin:terminal.read` (`{ id, lines?, ansi? }`) — read terminal scrollback (default `120`, max `500` lines). Online nodes return authoritative `source: 'live_tmux'`; offline nodes explicitly fall back to `source: 'cached_tail'`. All outputs are redacted by `SecretStash`.
- `builtin:terminal.send` (`{ id, text?, enter?, keys?, requestId?, expectedGeneration? }`) — send literal UTF-8 text (`<= 64 KiB`) and/or allowlisted named keys (`Enter`, `Escape`, `Tab`, `BTab`, `BSpace`, `Up/Down/Left/Right`, `Home/End/PageUp/PageDown`, `C-a`..`C-z`, `M-a`..`M-z`, `F1`..`F12`). Pass `expectedGeneration` to guard against writing into a restarted session (`409 terminal_generation_conflict`), and `requestId` to deduplicate retries.
- `builtin:terminal.wait` (`{ id, targets?, timeoutMs?, includeTailLines? }`) — wait for `needs_attention`, `idle_hint`, `exited`, or `offline` (default `60000ms`, max `300000ms`). Idempotent and cancellable (`status: 'matched' | 'timeout' | 'cancelled'`).
- `builtin:terminal.restart` (`{ id, expectedGeneration? }`) — respawn an exited terminal and increment `generation`.
- `builtin:terminal.rename` (`{ id, title }`) — update display title (`1..120` printable characters).
- `builtin:terminal.close` (`{ id }`) — terminate and remove the terminal (if the node is offline, writes a `closing` tombstone cleaned up on reconnect).
- `builtin:terminal.presets_list` (`{}`) — list effective built-in (`shell`, `agy`, `claude`, `codex`) and custom presets.
- `builtin:terminal.preset_save` (`{ id, name, command?, args?, env?, probeBinary?, statusStrategy?, blockedPatterns? }`) — add or override a declarative CLI preset.
- `builtin:terminal.preset_delete` (`{ id }`) — delete a custom preset or reset an overridden built-in preset.
- `builtin:terminal.complete_terminals` (`{ query?, limit?, nodeId? }`) — list structured `@` context reference candidates.

## Three-Axis Status & Human Handoff Protocol

Always interpret the three orthogonal status axes honestly:

1. **`processState`**: objective OS process state (`starting | running | exited | offline | error`).
2. **`agentSignal`**: observed signal with `kind` (`unknown | working | needs_attention | idle_hint`), `source` (`hook | osc_bell | tmux_meta | output_heuristic`), `confidence` (`high | medium | low`), and optional sanitized `summary`.
   - `idle_hint` (`low` confidence) means output went quiet for 3 seconds without matching a blocked prompt — **always call `builtin:terminal.read` to verify actual terminal output before assuming work finished**.
   - `needs_attention` means the CLI agent likely paused for approval, login, or human input.
3. **`unreadAttention`**: user-facing unread flag; opening the terminal clears `unreadAttention` without clearing `needs_attention`.

When `wait` returns `needs_attention`:
1. Call `builtin:terminal.read` to inspect the exact prompt.
2. If it requires human approval or interactive TUI takeover, report the terminal ID, node, title, and prompt summary clearly to the user so they can open the terminal directly in the Helmx Web workspace.

## Guardrails & Error Codes

- **POSIX nodes only**: native `win32` nodes return `400 terminal_platform_unsupported`. Nodes missing `tmux >= 3.0` return `409 terminal_tmux_unavailable`.
- **Workspace restriction (`Profile.restrictToCwd`)**: restricted conversations may only create and operate on terminals on the same `nodeId` whose `cwd` stays inside the conversation working directory, and cannot override `command` with arbitrary non-preset executables (`403 path_outside_workspace`).
- **Reserved environment variables**: `HELMX_TOKEN`, `HELMX_EXECUTION_SCOPE`, `HELMX_TERMINAL_ID`, `HELMX_TMUX_SOCKET`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, and `DYLD_INSERT_LIBRARIES` are rejected (`400 validation_error`).
- **Plan Mode**: write actions (`create`, `send`, `restart`, `rename`, `close`, `preset_save`, `preset_delete`) are non-idempotent and automatically blocked in read-only Plan Mode; read-only actions (`list`, `probe_node`, `read`, `wait`, `presets_list`, `complete_terminals`) remain allowed.
