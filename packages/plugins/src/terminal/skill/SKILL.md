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
- `builtin:terminal.create` (`{ nodeId, cwd, presetId?, model?, title?, command?, args?, env?, requestId?, conversationId? }`) — create a persistent terminal. Pass `model` (CLI `--model <id>`) on model-capable presets (`agy`, `claude`, `codex`, or custom presets declaring `modelFlag`); passing `model` on `shell` or a preset without `modelFlag` is rejected (`400 validation_error`). `model` is persisted and preserved across `restart`. Pass a deterministic `requestId` on retries so a timeout retry never spawns a duplicate CLI session.
- `builtin:terminal.preset_models` (`{ presetId, nodeId?, refresh? }`) — list static and live-probed CLI models for a preset (probes `agy models` on the target node with a 5-minute TTL cache when `presetId === 'agy'`, falling back honestly to curated static options when offline or unavailable).
- `builtin:terminal.read` (`{ id, lines?, ansi? }`) — read terminal scrollback (default `120`, max `500` lines). Online nodes return authoritative `source: 'live_tmux'`; offline nodes explicitly fall back to `source: 'cached_tail'`. All outputs are redacted by `SecretStash`.
- `builtin:terminal.send` (`{ id, text?, enter?, keys?, requestId?, expectedGeneration? }`) — send literal UTF-8 text (`<= 64 KiB`) and/or allowlisted named keys (`Enter`, `Escape`, `Tab`, `BTab`, `BSpace`, `Up/Down/Left/Right`, `Home/End/PageUp/PageDown`, `C-a`..`C-z`, `M-a`..`M-z`, `F1`..`F12`). Pass `expectedGeneration` to guard against writing into a restarted session (`409 terminal_generation_conflict`), and `requestId` to deduplicate retries.
- `builtin:terminal.wait` (`{ id, targets?, timeoutMs?, includeTailLines? }`) — wait for `needs_attention`, `idle_hint`, `exited`, or `offline` (default `60000ms`, max `300000ms`). Idempotent and cancellable (`status: 'matched' | 'timeout' | 'cancelled'`). After `send(..., { enter: true })`, a ~1.5s startup grace prevents resolving immediately on a stale pre-send `idle_hint`.
- `builtin:terminal.restart` (`{ id, expectedGeneration? }`) — respawn an exited terminal (preserving `command`, `args`, `env`, and `model`) and increment `generation`.
- `builtin:terminal.rename` (`{ id, title }`) — update display title (`1..120` printable characters).
- `builtin:terminal.close` (`{ id }`) — terminate and remove the terminal (if the node is offline, writes a `closing` tombstone cleaned up on reconnect).
- `builtin:terminal.presets_list` (`{}`) — list effective built-in (`shell`, `agy`, `claude`, `codex`) and custom presets (including `modelFlag`, `defaultModel`, and static `models`).
- `builtin:terminal.preset_save` (`{ id, name, command?, args?, env?, probeBinary?, statusStrategy?, blockedPatterns?, modelFlag?, defaultModel?, models? }`) — add or override a declarative CLI preset.
- `builtin:terminal.preset_delete` (`{ id }`) — delete a custom preset or reset an overridden built-in preset.
- `builtin:terminal.complete_terminals` (`{ query?, limit?, nodeId? }`) — list structured `@` context reference candidates.
- `builtin:terminal.list_workspace_files` (`{ id, query?, limit? }`) — list ranked workspace files inside a terminal's working directory for SendBox `@` autocomplete (`409 node_offline` when the terminal's node is offline).
- `builtin:terminal.preferences_get` (`{}`) / `builtin:terminal.preferences_save` (`{ keybindings?, mobileToolbarIds? }`) — read or persist server-synced terminal macro keybindings and mobile toolbar layout.

## Evidence-Based Three-Axis Status & Human Handoff Protocol

Always interpret the three orthogonal status axes honestly:

1. **`processState`**: objective OS process state (`starting | running | exited | offline | error`).
2. **`agentSignal`**: evidence-based signal with `kind` (`idle_hint | unknown | working | needs_attention`), `source` (`hook | osc_bell | tmux_meta | output_heuristic`), `confidence` (`high | medium | low`), and optional sanitized `summary`. Arbitrary terminal output bytes (banners, typing echo, resizes, cursor blinks) NEVER flip a terminal to `working`.
   - **Shell mode (no CLI agent active)**:
     - `idle_hint` (`source: 'tmux_meta'`): foreground process is an interactive shell (`sh`, `bash`, `zsh`, `fish`, etc.) sitting at a prompt.
     - `unknown` (`source: 'tmux_meta'`, `summary: foregroundCommand`): a non-shell foreground process (`vim`, `htop`, `pnpm`, `sleep`, `ssh`) is running. Calling `wait({ targets: ['idle_hint'] })` after `send("pnpm test", { enter: true })` blocks while `unknown` and resolves as soon as the command exits back to the shell (`idle_hint`).
   - **Agent mode (`agy`, `claude`, `codex` — including Node/Python-wrapped CLIs launched inside `shell`)**:
     - Precedence: Hook `@helmx_state` (`high`) > OSC 9/777/99 / BEL (`needs_attention`) > throttled rendered-screen & OSC `paneTitle` rules (`working` on active spinners/progress/tasks, `needs_attention` on permission/approval dialogs, otherwise `idle_hint`).
     - Transitioning from `working` to `idle_hint` requires ~1.2s of continuous non-working evidence (`PendingIdle`) to prevent flicker between tool calls.
     - Always call `builtin:terminal.read` after `wait` returns `idle_hint` to verify actual terminal output before assuming a task succeeded.
3. **`unreadAttention`**: user-facing unread flag raised on `needs_attention`, process exit, or completion of active work (`working`/`unknown` -> `idle_hint`) while unfocused; opening/focusing the terminal clears `unreadAttention` without clearing `needs_attention`.

When `wait` returns `needs_attention`:
1. Call `builtin:terminal.read` to inspect the exact prompt.
2. If it requires human approval or interactive TUI takeover, report the terminal ID, node, title, and prompt summary clearly to the user so they can open the terminal directly in the Helmx Web workspace.

## Guardrails & Error Codes

- **POSIX nodes only**: native `win32` nodes return `400 terminal_platform_unsupported`. Nodes missing `tmux >= 3.0` return `409 terminal_tmux_unavailable`.
- **Workspace restriction (`Profile.restrictToCwd`)**: restricted conversations may only create and operate on terminals on the same `nodeId` whose `cwd` stays inside the conversation working directory, and cannot override `command` with arbitrary non-preset executables (`403 path_outside_workspace`).
- **Reserved environment variables**: `HELMX_TOKEN`, `HELMX_EXECUTION_SCOPE`, `HELMX_TERMINAL_ID`, `HELMX_TMUX_SOCKET`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, and `DYLD_INSERT_LIBRARIES` are rejected (`400 validation_error`).
- **Plan Mode**: write actions (`create`, `send`, `restart`, `rename`, `close`, `preset_save`, `preset_delete`, `preferences_save`) are non-idempotent and automatically blocked in read-only Plan Mode; read-only actions (`list`, `probe_node`, `preset_models`, `read`, `wait`, `presets_list`, `complete_terminals`, `list_workspace_files`, `preferences_get`) remain allowed.
