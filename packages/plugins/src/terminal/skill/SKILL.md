---
name: terminal
description: Use when autonomously creating, driving, inspecting, waiting on, steering, or handing off persistent cross-node tmux terminals and interactive CLI agents (shell, agy, claude, codex, or custom presets) via builtin:terminal actions.
managedByPlugin: builtin:terminal
---

# Autonomous Cross-Node Terminal Driving (`builtin:terminal`)

Use `builtin:terminal` to launch, drive, inspect, and orchestrate long-lived interactive PTY terminals on local or remote POSIX compute nodes (`Linux`, `macOS`, `WSL2`). Sessions run inside an isolated per-Hub `tmux -L helmx-<ownerId>` server with `history-limit 10000`, so running shells and CLI agents (`agy`, `claude`, `codex`, custom presets) survive browser disconnects, Hub restarts, and node daemon upgrades.

## When to Use `builtin:terminal` vs `bash`

- **Use `bash`** for quick, non-interactive one-shot commands.
- **Use `builtin:terminal`** to autonomously drive interactive TUI CLI agents (`agy`, `claude`, `codex`), run long-lived dev servers/builds/REPLs, orchestrate parallel work across multiple compute nodes, or hand off red-tier approvals to a human in the Web terminal UI.

## Recommended Session Geometry & Parallel Multi-Node Orchestration

- **Launch wide terminals for TUI agents**: pass `cols: 160, rows: 48` on `create` so Ink/React TUIs (`agy`, `claude`, `codex`) avoid cramped line wraps, truncated diffs, or collapsed permission menus.
- **Idempotent creation**: pass a deterministic `requestId` on retries so a timeout retry never spawns duplicate CLI agent sessions.
- **Parallel multi-node orchestration**: call `probe_node` across target nodes, spawn independent terminals on multiple `nodeId`s (for example `local`, `gpu-01`, `build-02`) with distinct `cwd`s, drive them in parallel with `send`, and coordinate completion via `wait` (`matchText`, `idle_hint`, `needs_attention`, `exited`).

## Public Actions (`run_action`, Action-First)

Inside Agent turns, always call `run_action({ actionId, input })` (or `run_action({ actionId, describe: true })` to inspect full JSON Schemas) — never shell out to `helmx terminal` via `bash`. Equivalent `helmx terminal <subcmd>` CLI commands are for human terminals or external scripts:

- `builtin:terminal.probe_node` (`{ nodeId, refresh? }`) — check whether a node supports persistent terminals (`tmux >= 3.0`), detect tmux capabilities, and list installed preset binaries (`agy`, `claude`, `codex`, custom).
- `builtin:terminal.list` (`{ nodeId?, conversationId? }`) — list active terminals with three-axis runtime status (`processState`, `agentSignal`, `unreadAttention`, `attachedClients`, `nodeOnline`), `foregroundCommand`, and normalized `activeProcess`.
- `builtin:terminal.mark_read` (`{ id?, all? }`) — clear `unreadAttention` on one terminal (`id`) or all accessible terminals (`all: true`) without dismissing live `needs_attention`.
- `builtin:terminal.create` (`{ nodeId, cwd, presetId?, model?, title?, cols?, rows?, command?, args?, env?, requestId?, conversationId? }`) — create a persistent terminal (`cols: 160, rows: 48` recommended for TUI agents). Omitting `title` atomically allocates a unique title (`<Preset> (<folder>)`, `#2`, `#3`…). Pass `model` on model-capable presets (`agy`/`claude`/`codex` or custom `modelFlag`); passing `model` without `modelFlag` returns `400 validation_error`. `model` persists across `restart`.
- `builtin:terminal.duplicate` (`{ id, title?, cols?, rows?, requestId? }`) — duplicate an open terminal on the same node and directory, preserving preset, model, and private launch config (`command`/`args`/`env`) with a unique auto-title (`requestId` idempotent; `restrictToCwd`-guarded).
- `builtin:terminal.recent_workspaces` (`{ nodeId?, limit? }`) — list deduplicated recent workspaces across active terminals and agent profiles (`restrictToCwd`-guarded).
- `builtin:terminal.preset_models` (`{ presetId, nodeId?, refresh? }`) — list static and live-probed CLI models (5-minute TTL cache on `agy models`, falling back honestly to curated static options when offline/unavailable).
- `builtin:terminal.read` (`{ id, lines?, ansi?, offset?, grep?, caseSensitive?, contextLines? }`) — read terminal scrollback (default `120`, max `500` lines per page, up to `10000` tmux scrollback lines).
  - Returns `{ content, lines, offset, totalLines, hasMore, truncated, alternateScreen, source, processState, generation, matchCount? }`.
  - **Deterministic pagination**: set `offset` (`0..50000`, lines skipped from the bottom) to walk backwards through scrollback while `hasMore === true`.
  - **Linear `grep`**: pass `grep` (`1..256` chars, literal `O(N)` substring search without RegExp), optional `caseSensitive` (default `false`), and `contextLines` (`0..10`, default `2`) to retrieve merged `L<lineNum>: <text>` hunks separated by `---` plus `matchCount`, paginated via `offset`/`lines`.
  - **Offline honesty**: online attached terminals return `source: 'live_tmux'` with live `alternateScreen`. Plain tail reads (`offset === 0 && !grep`) on offline/detached terminals fall back honestly to `source: 'cached_tail'` (`alternateScreen: false`); requesting `offset > 0` or `grep` while offline/detached throws explicit `409 node_offline` (never serves truncated tail as full history). All outputs are redacted by `SecretStash`.
- `builtin:terminal.send` (`{ id, text?, enter?, keys?, bracketedPaste?, enterDelayMs?, steps?, requestId?, expectedGeneration? }`) — send literal UTF-8 text (`<= 64 KiB`), allowlisted named keys (`Enter`, `Escape`, `Tab`, `BTab`, `BSpace`, `Up/Down/Left/Right`, `Home/End/PageUp/PageDown`, `C-a`..`C-z`, `M-a`..`M-z`, `F1`..`F12`; at most `32` keys per call), and/or controlled multi-step sequences.
  - **`bracketedPaste` (`'auto' | true | false`, default `'auto'`)**: under `'auto'`, multi-line `text` sent to a known TUI/Agent session (`agy`, `claude`, `codex`, or non-shell `agent-*` strategy) is automatically sanitized (stripping `\x1b`, `\x9b`, DEL, and C0 control chars except `\t`/`\n`) and wrapped in `\x1b[200~...\x1b[201~]` so multi-line prompts never split or break out, while plain `sh`/`cat` sessions never receive stray bracketed-paste bytes.
  - **`enterDelayMs` (`0..5000`)**: when `enter: true` and text used bracketed paste or contained `\n`, defaults to `40` ms so Ink/TUI apps (`agy`/`claude`/`codex`) reliably submit instead of swallowing `\r` as a pasted newline; defaults to `0` otherwise.
  - **`steps` (`1..32` items)**: sequential `{ text?, key?, delayMs? }` actions (`text <= 4096B`, `key` in allowlist, `delayMs 0..5000`, total delay `<= 30000ms`); every step must carry at least one of `text`, `key`, or `delayMs` (an empty `{}` or `{ text: '' }` step is rejected with `400 validation_error`), abortable and tracked in plugin `liveTasks`. Ideal for interactive menus (`[{ key: 'Down' }, { delayMs: 40 }, { key: 'Enter' }]`), `y+Enter` confirmations, or `BTab` mode toggles.
  - Inputs to the same terminal are serialized (never interleaved) and share one operation lock with `restart`.
  - Pass `expectedGeneration` to guard against writing into a restarted session (`409 terminal_generation_conflict`), and `requestId` to deduplicate retries (a retry issued while the first attempt is still in flight is coalesced instead of typed twice).
- `builtin:terminal.wait` (`{ id, targets?, timeoutMs?, includeTailLines?, matchText?, matchCaseSensitive? }`) — wait for output text or state transitions (default `60000ms`, max `300000ms`), idempotent and cancellable (`status: 'matched' | 'timeout' | 'cancelled'`).
  - **`matchText` (`1..256` chars, linear `O(N)` substring match, zero RegExp)**: wakes immediately with `matchedTarget: 'match_text'` and sanitized `matchedLine` (max `240` chars, redacted by `SecretStash`) as soon as `matchText` appears in stripped output or rendered screen captures. When `matchText` is set and `targets` is omitted, `targets` defaults to `['exited', 'offline']` so `wait` will not exit prematurely on `idle_hint`.
  - Without `matchText`, `targets` defaults to `['needs_attention', 'idle_hint', 'exited', 'offline']`. After `send(..., { enter: true })`, a ~1.5s startup grace prevents resolving immediately on a stale pre-send `idle_hint`.
- `builtin:terminal.restart` (`{ id, expectedGeneration? }`) — respawn an exited terminal (preserving its privately stored `command`, `args`, `env`, and `model`) and increment `generation`.
- `builtin:terminal.rename` (`{ id, title }`) — update display title (`1..120` printable characters).
- `builtin:terminal.close` (`{ id }`) — terminate and remove the terminal. The record is deleted only after the remote tmux session is confirmed gone; when the node is offline or the kill cannot be confirmed the terminal is kept as a `closing` tombstone (`tombstoned: true`) that `reconcile` retries.
- `builtin:terminal.clear` (`{ id }`) — clear screen and tmux scrollback history on normal buffers (in `alternateScreen`, redraws only without wiping history and reports `clearedHistory: false, alternateScreen: true`).
- `builtin:terminal.prune_exited` (`{ nodeId?, onlyClean? }`) — batch-close exited terminals in scope (pass `onlyClean: true` to preserve non-zero crash logs).
- `builtin:terminal.presets_list` (`{}`) — list effective built-in (`shell`, `agy`, `claude`, `codex`) and custom presets (private `command`/`args`/`env` never echoed).
- `builtin:terminal.preset_save` (`{ id, name, command?, args?, env?, probeBinary?, statusStrategy?, blockedPatterns?, workingPatterns?, modelFlag?, defaultModel?, models? }`) — add/override a preset (strategy/pattern edits hot-apply; omitted `command`/`args`/`env` keep stored values; `restrictToCwd` returns `403`).
- `builtin:terminal.preset_delete` (`{ id }`) — delete a custom preset or reset a built-in override (`restrictToCwd` returns `403`).
- `builtin:terminal.complete_terminals` (`{ query?, limit?, nodeId? }`) — list structured `@` context reference candidates.
- `builtin:terminal.list_workspace_files` (`{ id, query?, limit? }`) — list ranked workspace files for SendBox `@` autocomplete (`409 node_offline` when offline).
- `builtin:terminal.preferences_get` (`{}`) — read server-synced shortcut macros (`keybindings`) and mobile toolbar order (`mobileToolbarIds`).
- `builtin:terminal.preferences_save` (`{ upsertKeybindings?, removeKeybindingIds?, keybindings?, mobileToolbarIds? }`) — save shortcut macros and mobile toolbar order (`restrictToCwd` returns `403`). Prefer incremental `upsertKeybindings` / `removeKeybindingIds` (mutually exclusive with full-replacement `keybindings`; removing IDs prunes `kb:<id>` from `mobileToolbarIds`). Keybindings support `processes?: string[]` (empty = common), `target?: 'terminal' | 'sendbox'` (SendBox supports `{{var}}`, `{{var=default}}`, `{{var:a|b}}`, `{{path@file}}`, `{{dir@directory}}`), and `steps` (`delay` steps may omit `value` when `delayMs` is set).

## Agent-First Autonomous Driving Loop & 3-Tier Guardrail Matrix

You are the primary driver of the terminal — do **not** bounce routine prompts back to the human. Follow the drive loop: `send` -> `wait` -> `read` (verify exact screen/prompt) -> act per tier:

| Tier | Scope | Required Action |
| :--- | :--- | :--- |
| **Green (Auto-Approve after `read` verification)** | Routine workspace file reads/edits, running tests/linters/builds inside the workspace, harmless TUI mode switches (`BTab` Plan/Auto toggle), confirming project trust inside the assigned workspace. | First call `read` to verify the exact prompt, then drive directly via `send` — e.g. `{ keys: ['Enter'] }`, `{ steps: [{ text: 'y' }, { delayMs: 40 }, { key: 'Enter' }] }`, `{ steps: [{ key: 'Down' }, { delayMs: 40 }, { key: 'Enter' }] }`, or `{ keys: ['BTab'] }` — without interrupting the human. |
| **Yellow (Auto-Steer)** | The CLI agent is looping, stalled on a bad approach, editing the wrong files, or drifting off-task. | Interrupt cleanly via `send({ keys: ['Escape'] })` or `send({ keys: ['C-c'] })`, verify via `read`, and send a clear corrective multi-line prompt (`send({ text, enter: true })` uses auto bracketed paste + `40ms` enter delay). |
| **Red (Escalate to Human)** | Out-of-workspace sensitive paths (`~/.ssh`, `/etc`, credentials), destructive deletes (`rm -rf` outside scratch, database drops), remote `git push` / force-push / production deploys, missing credentials / OAuth login / CAPTCHA / 2FA gates. | **Stop immediately** — do NOT approve or bypass. Report the terminal ID, node, title, and the **verbatim prompt** captured via `read` so the human can take over directly in the Helmx Web terminal UI. |

## Long-Output & Alternate-Screen Strategy

- **Check `alternateScreen` in `read` results**: full-screen TUIs (`agy`, `claude`, `codex`, `vim`, `less`) frequently run with `alternateScreen: true`, where tmux keeps only the visible viewport rather than normal scrollback history.
- **Preferred pattern for multi-screen reports, diffs, or articles**: when asking a CLI agent inside a terminal to generate long output (especially when `alternateScreen: true`), explicitly instruct it to write the result to a workspace file (for example `.helmx-tmp/report.md` or a scratch path inside the repo) and then read that file directly with `read_file` instead of scraping the terminal viewport.
- **Inspecting existing normal-buffer scrollback (`alternateScreen: false`)**:
  - Use `read({ id, grep: 'FAIL', contextLines: 4 })` to jump straight to error lines across up to `10000` scrollback lines.
  - Use `read({ id, lines: 200, offset: 200 })` to paginate backwards deterministically while `hasMore === true`.

## Evidence-Based Three-Axis Status

Always interpret the three orthogonal status axes honestly:

1. **`processState`**: objective OS process state (`starting | running | exited | offline | error`).
2. **`agentSignal`**: evidence-based signal with `kind` (`idle_hint | unknown | working | needs_attention`), `source` (`hook | osc_bell | tmux_meta | output_heuristic`), `confidence` (`high | medium | low`), and optional sanitized `summary`. Arbitrary terminal output bytes NEVER flip a terminal to `working`.
   - **Shell mode**: `idle_hint` (`tmux_meta`) when an interactive shell is at its prompt; `unknown` (`tmux_meta`) while a foreground command runs.
   - **Agent mode (`agy`, `claude`, `codex`)**: Hook `@helmx_state` (`high`) > OSC 9/777/99 / BEL (`needs_attention`) > throttled rendered-screen & OSC `paneTitle` rules (`PendingIdle` ~1.2s before leaving `working`).
   - Always call `builtin:terminal.read` after `wait` returns `idle_hint` or `needs_attention` to verify actual terminal output before acting.
3. **`unreadAttention`**: user-facing unread flag raised on `needs_attention`, exit, or work completion while unfocused; focusing clears `unreadAttention` without mutating `needs_attention`.

## Guardrails & Error Codes

- **POSIX nodes only**: native `win32` nodes return `400 terminal_platform_unsupported`. Nodes missing `tmux >= 3.0` return `409 terminal_tmux_unavailable`.
- **Workspace restriction (`Profile.restrictToCwd`)**: restricted conversations may only operate on same-node terminals inside the conversation `cwd` without overriding `command` (`403 path_outside_workspace`). Fail-closed: missing/unreadable conversation or profile refuses all conversation-bound actions and `@` references (`403 path_outside_workspace`). Global writes (`preset_save`, `preset_delete`, `preferences_save`) are allowed in unrestricted conversations/CLI/Web and refused (`403 path_outside_workspace`) under `Profile.restrictToCwd`.
- **Reserved environment variables**: `HELMX_TOKEN`, `HELMX_EXECUTION_SCOPE`, `HELMX_TERMINAL_ID`, `HELMX_TMUX_SOCKET`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, and `DYLD_INSERT_LIBRARIES` are rejected (`400 validation_error`).
- **Plan Mode**: write actions (`create`, `duplicate`, `send`, `restart`, `rename`, `close`, `clear`, `prune_exited`, `preset_save`, `preset_delete`, `preferences_save`) are non-idempotent and automatically blocked in read-only Plan Mode; read-only actions (`list`, `probe_node`, `preset_models`, `read`, `wait`, `presets_list`, `complete_terminals`, `list_workspace_files`, `recent_workspaces`, `preferences_get`) remain allowed.
