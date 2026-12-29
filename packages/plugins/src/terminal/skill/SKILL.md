---
name: terminal
description: Use when autonomously creating, driving, inspecting, waiting on, steering, or handing off persistent cross-node terminals and interactive CLI agents (shell, agy, claude, codex, custom presets) via builtin:terminal actions on POSIX (tmux) and native Windows (psmux) nodes.
managedByPlugin: builtin:terminal
---

# Autonomous Cross-Node Terminal Driving (`builtin:terminal`)

Use `builtin:terminal` to launch, drive, inspect, and orchestrate long-lived interactive PTY terminals on local or remote compute nodes: POSIX (`Linux`, `macOS`, `WSL2`) nodes run sessions inside an isolated per-Hub `tmux -L helmx-<ownerId>` server, native Windows (`win32`) inside an isolated per-Hub `psmux -L helmx-<ownerId>` server. Both keep `history-limit 10000`, so shells and CLI agents survive browser disconnects, Hub restarts and node upgrades.

## Backend Requirements per Node Platform

- POSIX (`linux` / `darwin` / WSL2): `tmux >= 3.0` on `PATH`.
- Native Windows (`win32`): `psmux >= 3.4.1`, or `3.4.0` built from approved commit `bfa1503cda5f10b87d168af7f51c2f7564447c07`; any other `3.4.0` build (including upstream `v3.4.0` / `20aa1d7`) fails the whitelist gate with `status: 'incompatible'`.

## Session Geometry & Orchestration

- Use `bash` for quick one-shot commands; `builtin:terminal` is for interactive TUI CLI agents (`agy`, `claude`, `codex`), long-lived dev servers/builds/REPLs, parallel work across nodes, and handing red-tier approvals to a human in the Web terminal.
- Pass `cols: 160, rows: 48` on `create` so Ink/React TUIs avoid cramped wraps, and a deterministic `requestId` on retries so a timeout never spawns duplicates. Orchestrate in parallel by `probe_node`-ing targets, spawning terminals on multiple `nodeId`s with distinct `cwd`s, driving them with `send` and coordinating via `wait` (`matchText`, `idle_hint`, `needs_attention`, `exited`).

## Public Actions (`run_action`, Action-First)

Inside Agent turns always call `run_action({ actionId, input })` (`describe: true` for full JSON Schemas) — never shell out to `helmx terminal` via `bash`; the CLI is for humans or external scripts:

- `builtin:terminal.probe_node` (`{ nodeId, refresh? }`) — check backend availability and installed preset binaries. `capabilities`: `backend` (`tmux` | `psmux`), `status` (`ready | missing | incompatible | error`), `available`, `version`, `arch`, `buildCommit`, `defaultShell`, `managedBinDir`, `installHint`, `errorCode`, `errorMessage` — read these instead of assuming `tmux`. Pass `refresh: true` after installing or replacing a backend binary.
- `builtin:terminal.list` (`{ nodeId?, conversationId? }`) — active terminals with three-axis runtime status (`processState`, `agentSignal`, `unreadAttention`, `attachedClients`, `nodeOnline`), `foregroundCommand`, `activeProcess`.
- `builtin:terminal.mark_read` (`{ id?, all? }`) — clear `unreadAttention` on one (`id`) or all (`all: true`) accessible terminals without dismissing live `needs_attention`.
- `builtin:terminal.create` (`{ nodeId, cwd, presetId?, model?, title?, cols?, rows?, command?, args?, env?, requestId?, conversationId? }`) — create a persistent terminal (`cwd` must be an existing absolute directory). Omitting `title` allocates a unique title (`<Preset> (<folder>)`, `#2`, `#3`…). `model` requires a `modelFlag` preset (`agy`/`claude`/`codex` or custom; otherwise `400 validation_error`) and persists across `restart`.
- `builtin:terminal.duplicate` (`{ id, title?, cols?, rows?, requestId? }`) — duplicate an open terminal on the same node/cwd, keeping preset, model and private launch config (`requestId` idempotent; `restrictToCwd`-guarded).
- `builtin:terminal.recent_workspaces` (`{ nodeId?, limit? }`) — deduplicated recent workspaces across active terminals and agent profiles (`restrictToCwd`-guarded).
- `builtin:terminal.preset_models` (`{ presetId, nodeId?, refresh? }`) — static and live-probed CLI models (5-minute TTL on `agy models`; honest curated fallback when offline).
- `builtin:terminal.read` (`{ id, lines?, ansi?, offset?, grep?, caseSensitive?, contextLines? }`) — read scrollback (default `120`, max `500` lines per page, up to `10000` lines); returns `{ content, lines, offset, totalLines, hasMore, truncated, alternateScreen, source, processState, generation, matchCount? }`. `offset` (`0..50000`) pages backwards while `hasMore === true`; linear `grep` (`1..256` chars, zero RegExp, `contextLines` default `2`) returns `L<lineNum>: <text>` hunks separated by `---` plus `matchCount`.
  - **Offline honesty**: attached terminals return `source: 'live_tmux'` with live `alternateScreen`; plain tail reads on offline/detached terminals fall back to `source: 'cached_tail'`, while `offset > 0` / `grep` while offline throws `409 node_offline` (never a truncated tail as full history). Output is redacted by `SecretStash`.
- `builtin:terminal.send` (`{ id, text?, enter?, keys?, bracketedPaste?, enterDelayMs?, steps?, requestId?, expectedGeneration? }`) — send UTF-8 text (`<= 64 KiB`), allowlisted named keys (`Enter`, `Escape`, `Tab`, `BTab`, `BSpace`, arrows, `Home/End/PageUp/PageDown`, `C-a`..`C-z`, `M-a`..`M-z`, `F1`..`F12`; max `32`), or multi-step sequences.
  - **`bracketedPaste`**: `'auto'` sanitizes multi-line `text` (strips `\x1b`, `\x9b`, DEL and C0 except `\t`/`\n`) and wraps it in `\x1b[200~...\x1b[201~]` for TUI/Agent sessions (`agy`, `claude`, `codex`, non-shell `agent-*`), never for plain `sh`/`cat`. **`enterDelayMs`** defaults to `40` ms when `enter: true` with pasted/newline text (so Ink/TUI apps submit), else `0`.
  - **`steps` (`1..32`)**: sequential `{ text?, key?, delayMs? }` (`text <= 4096B`, `delayMs 0..5000`, total `<= 30000ms`); each step needs a field (`400 validation_error`); abortable, tracked in `liveTasks`. Inputs to one terminal are serialized and share one lock with `restart`; `expectedGeneration` refuses writes into a restarted session (`409 terminal_generation_conflict`); `requestId` coalesces in-flight retries.
- `builtin:terminal.wait` (`{ id, targets?, timeoutMs?, includeTailLines?, matchText?, matchCaseSensitive? }`) — wait for output text or state transitions (default `60000ms`, max `300000ms`), idempotent and cancellable (`status: 'matched' | 'timeout' | 'cancelled'`). `matchText` (`1..256` chars, zero RegExp) wakes immediately with `matchedTarget: 'match_text'` and a sanitized `matchedLine`; `targets` then defaults to `['exited', 'offline']`, otherwise to `['needs_attention', 'idle_hint', 'exited', 'offline']` with a ~1.5s grace after `send(..., { enter: true })` that skips the stale pre-send `idle_hint`.
- `builtin:terminal.restart` (`{ id, expectedGeneration? }`) — respawn an exited terminal (keeping its private `command`, `args`, `env`, `model`) and increment `generation`.
- `builtin:terminal.rename` (`{ id, title }`) — update the display title (`1..120` chars).
- `builtin:terminal.close` (`{ id }`) — terminate and remove the terminal; deleted only after the node session is confirmed gone, otherwise kept as a `closing` tombstone (`tombstoned: true`) that `reconcile` retries.
- `builtin:terminal.upload_attachment` (`{ id, artifactId?, conversationId?, sourcePath?, filename? }`) stores a file on the terminal node. Choose one source. Use `artifactId` for a readable conversation artifact and optionally specify its owning `conversationId`. Use `sourcePath` for a POSIX relative file path under the terminal cwd on its own node (up to 50 MiB). If either the caller or the terminal's linked conversation is restricted, storage stays in the workspace. Upload returns a managed `path` and sends no keystrokes. Quote the path appropriately if you later use `send`.
- `builtin:terminal.resize` (`{ id, cols, rows, expectedGeneration? }`) sets 10–500 columns and 4–200 rows. It returns the observed geometry. A later focused browser resize can change it.
- `builtin:terminal.redraw` (`{ id, expectedGeneration? }`) refreshes the display and preserves scrollback. It may also resume a directly launched non-shell TUI on POSIX.
- `builtin:terminal.resync` (`{ id, expectedGeneration? }`) reattaches if needed, refreshes connected views and returns redacted live screen `content`, dimensions and `alternateScreen`. All three viewport actions require an online node.
- `builtin:terminal.clear` (`{ id }`) — clear screen and scrollback on normal buffers (in `alternateScreen`, redraws only and reports `clearedHistory: false, alternateScreen: true`).
- `builtin:terminal.prune_exited` (`{ nodeId?, onlyClean? }`) — batch-close exited terminals in scope (`onlyClean: true` keeps non-zero crash logs).
- `builtin:terminal.presets_list` (`{}`) — effective built-in (`shell`, `agy`, `claude`, `codex`) and custom presets (private `command`/`args`/`env` never echoed).
- `builtin:terminal.preset_save` (`{ id, name, command?, args?, env?, probeBinary?, statusStrategy?, blockedPatterns?, workingPatterns?, modelFlag?, defaultModel?, models? }`) — add/override a preset (pattern edits hot-apply; omitted `command`/`args`/`env` keep stored values; `restrictToCwd` → `403`).
- `builtin:terminal.preset_delete` (`{ id }`) — delete a custom preset or reset a built-in override (`restrictToCwd` → `403`).
- `builtin:terminal.complete_terminals` (`{ query?, limit?, nodeId? }`) — structured `@` context reference candidates.
- `builtin:terminal.list_workspace_files` (`{ id, query?, limit? }`) — ranked workspace files for SendBox `@` autocomplete (`409 node_offline` offline).
- `builtin:terminal.preferences_get` (`{}`) — server-synced shortcut macros (`keybindings`) and mobile toolbar order (`mobileToolbarIds`).
- `builtin:terminal.preferences_save` (`{ upsertKeybindings?, removeKeybindingIds?, keybindings?, mobileToolbarIds? }`) — save shortcut macros and mobile toolbar order (`restrictToCwd` → `403`); prefer incremental `upsertKeybindings` / `removeKeybindingIds` over full-replacement `keybindings` (removed IDs prune `kb:<id>`). Keybindings: `processes?: string[]` (empty = common; `.exe`/`.cmd`/`.bat` and path prefixes are stripped, so `pwsh.exe` / `cmd.exe` are `shell` and `claude.cmd` is `claude`), `target?: 'terminal' | 'sendbox'` (SendBox slots `{{var}}`, `{{var=default}}`, `{{var:a|b}}`, `{{path@file}}`, `{{dir@directory}}`), `steps`.

## Agent-First Driving Loop & 3-Tier Guardrail Matrix

You are the primary driver — do **not** bounce routine prompts back to the human. Loop: `send` -> `wait` -> `read` (verify the screen/prompt) -> act per tier:

- **Green (auto-approve after `read`)** — routine workspace file reads/edits, tests/linters/builds in the workspace, harmless TUI toggles (`BTab`), confirming project trust: `read` to verify the prompt, then `send` (`{ keys: ['Enter'] }`, `{ steps: [{ text: 'y' }, { delayMs: 40 }, { key: 'Enter' }] }`, `{ steps: [{ key: 'Down' }, { delayMs: 40 }, { key: 'Enter' }] }`, `{ keys: ['BTab'] }`).
- **Yellow (auto-steer)** — the CLI agent loops, stalls, edits wrong files, or drifts off-task: `send({ keys: ['Escape'] })` / `send({ keys: ['C-c'] })`, verify via `read`, then send a clear corrective prompt (`send({ text, enter: true })` = auto bracketed paste + `40ms` enter delay).
- **Red (escalate to human)** — out-of-workspace sensitive paths (`~/.ssh`, `/etc`, credentials), destructive deletes (`rm -rf` outside scratch, DB drops), remote `git push` / force-push / production deploys, missing credentials / OAuth / CAPTCHA / 2FA: **stop immediately**, never approve or bypass; report the terminal ID, node, title and the **verbatim prompt** from `read` for the human.

## Long-Output & Alternate-Screen Strategy

- Full-screen TUIs (`agy`, `claude`, `codex`, `vim`, `less`) run with `alternateScreen: true` (viewport only): for long reports have the agent write a workspace file (e.g. `.helmx-tmp/report.md`) and read it with `read_file` instead of scraping the viewport.
- Normal-buffer scrollback (`alternateScreen: false`): `read({ id, grep: 'FAIL', contextLines: 4 })` jumps to error lines across up to `10000` lines; `read({ id, lines: 200, offset: 200 })` pages backwards while `hasMore`.

## Evidence-Based Three-Axis Status

1. **`processState`**: objective OS process state (`starting | running | exited | offline | error`).
2. **`agentSignal`**: `kind` (`idle_hint | unknown | working | needs_attention`), `source` (`hook | osc_bell | tmux_meta | output_heuristic`), `confidence` (`high | medium | low`), optional sanitized `summary`. Arbitrary output bytes NEVER flip a terminal to `working`. Shell mode: `idle_hint` (`tmux_meta`) at the prompt, `unknown` while a foreground command runs. Agent mode: Hook `@helmx_state` (`high`) > OSC 9/777/99 / BEL (`needs_attention`) > throttled screen & OSC `paneTitle` rules (`PendingIdle` ~1.2s). Always `read` after `wait` returns `idle_hint` / `needs_attention` before acting. Windows has no `ps`-style descendant scanning: both axes rely on screen heuristics, OSC / BEL and control-channel metadata.
3. **`unreadAttention`**: unread flag raised on `needs_attention`, exit, or completion while unfocused; focusing clears it without touching `needs_attention`.

## Windows `psmux` Install & Verification Runbook

When `probe_node` reports `backend: 'psmux'` with `status: 'missing' | 'incompatible'` (the Web drawer's "Ask assistant to install" prefills it).

1. **Target location**: `<nodeDataDir>\terminal\bin\psmux-<commitOrVer>-<arch>\psmux.exe` (exact path in `capabilities.managedBinDir` / `installHint`; `<arch>` = `capabilities.arch`). The image name **must stay `psmux.exe`** — psmux finds its server by image name, so a renamed binary starts a server the Hub can never reattach. Keep it out of `<dataDir>/bin`; `probe_node --refresh` re-probes it without restarting `helmx-node`.
2. **Source — only one verifiable option today**: the approved build has **no official download and no pinned SHA256 manifest** (upstream only releases `v3.4.0` = `20aa1d7`, which **fails the gate**; the Helmx-hosted release + checksum manifest is not published yet), so never install the `v3.4.0` assets or `winget`/`scoop` packages. Build from the locked commit and verify the checkout first (`-V` embeds the git HEAD; dirty/shallow trees fail the gate):
   ```powershell
   git clone https://github.com/psmux/psmux.git; cd psmux
   git checkout bfa1503cda5f10b87d168af7f51c2f7564447c07
   git rev-parse HEAD   # must print bfa1503cda5f10b87d168af7f51c2f7564447c07
   cargo install --path . --locked   # or: cargo install --git https://github.com/psmux/psmux.git --rev bfa1503cda5f10b87d168af7f51c2f7564447c07
   ```
   Once upstream publishes `psmux >= 3.4.1` prefer it (`winget install psmux` / `scoop install psmux`, then copy `psmux.exe` into the managed directory or leave it on `PATH`) and verify downloads against a published checksum; until a manifest exists, record `Get-FileHash -Algorithm SHA256 <psmux.exe>` in the report (informational).
3. **`HELMX_PSMUX_PATH`** (optional, fail-closed): pins one binary; must be an absolute drive / UNC path named exactly `psmux.exe`. If missing or failing the gate the probe errors and **nothing else is probed**.
4. **Verify**: `helmx terminal probe --node-id <nodeId> --refresh` must return `status: 'ready'` (`psmux 3.4.0 (bfa1503c ...)` or `>= 3.4.1`).

### Windows Behaviour Notes

- **Isolation**: `PSMUX_DATA_DIR=<nodeDataDir>\terminal\psmux-data` + `PSMUX_NO_WARM=1` per session (both reserved in `env` / preset saves); inherited `PSMUX_*_DEBUG`, `PSMUX_LATENCY_LOG`, `TMUX`, `PSMUX`, `SHELL` are stripped.
- **Shell & cwd**: the managed `psmux.conf` pins the absolute `pwsh.exe` (preferred) or `powershell.exe` the probe found (`capabilities.defaultShell`). `cwd` must be an existing absolute drive (`C:\...`) or UNC (`\\server\share\...`) directory; drive-relative paths, NT prefixes, ADS and reserved device names are rejected.
- **Commands**: psmux never searches `PATH` — presets need absolute `.exe` / `.cmd` / `.bat` / `.ps1` paths (npm shims like `%APPDATA%\npm\claude.cmd`; `.ps1` starts via PowerShell). `clear` runs `clear-history` via the CLI (rejected in control mode); `restart` uses `respawn-pane -k`.
- **Attachments**: unrestricted remote Windows attachment caching returns `501 not_supported`; `restrictToCwd` conversations still upload into the workspace `.helmx/terminal-attachments/`.

## Guardrails & Error Codes

- **Backend availability**: POSIX nodes need `tmux >= 3.0` (`409 terminal_tmux_unavailable`); native Windows an approved `psmux` (`409 terminal_psmux_unavailable` / `terminal_psmux_incompatible`). Other platforms and non-`x64`/`arm64` Windows return `400 terminal_platform_unsupported`.
- **Workspace restriction (`Profile.restrictToCwd`)**: restricted conversations only operate on same-node terminals inside the conversation `cwd` without overriding `command`; a missing/unreadable conversation or profile fails closed (`403 path_outside_workspace`). Global writes (`preset_save`, `preset_delete`, `preferences_save`) are refused (`403`) under `Profile.restrictToCwd`.
- **Reserved environment variables**: `HELMX_TOKEN`, `HELMX_EXECUTION_SCOPE`, `HELMX_TERMINAL_ID`, `HELMX_TMUX_SOCKET`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `PSMUX_DATA_DIR`, `PSMUX_NO_WARM` are rejected (`400 validation_error`).
- **Plan Mode**: write actions (`create`, `duplicate`, `send`, `restart`, `rename`, `close`, `upload_attachment`, `resize`, `redraw`, `resync`, `clear`, `prune_exited`, `preset_save`, `preset_delete`, `preferences_save`) are blocked in read-only Plan Mode; the remaining read-only actions stay allowed.
