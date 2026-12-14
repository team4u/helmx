---
name: memory
description: Use when managing per-Profile hierarchical long-term memory (L0 MEMORY.md + L1 memory/<topic>.md) or Dream consolidation via update_memory and builtin:memory actions.
managedByPlugin: builtin:memory
---

# Long-Term Memory (Hierarchical & Dream)

Use `builtin:memory` to maintain durable cross-conversation preferences and domain knowledge in each Profile's two-tier Markdown store:
- **L0 `MEMORY.md`** (`<dataDir>/profiles/<profileId>/MEMORY.md`, **4,000-character hard cap**): injected wholesale into eligible top-level turns. Keep it compact for universal preferences, corrections, and global guardrails.
- **L1 `memory/<topic>.md`** (`<dataDir>/profiles/<profileId>/memory/<topic>.md`, **8,000-character body cap**, up to **32** topics per Profile): focused kebab-case topic files (`^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`) with a single-line `description` (<= 120 chars). Only the `<memory_topics>` index is injected per turn; read full topic bodies on demand.

## Core Mechanics & Guardrails

- **Single-lock atomic enforcement**: all L0 and L1 writes, 32-topic limits, symlink checks (`403 memory_path_escape`), and Dream multi-file CAS write-backs are serialized inside one Profile `withFileLock` after `ctx.host.redact`.
- **Top-level conversations only**: only top-level conversations (`parentConversationId === undefined`) receive `<memory>`, `<memory_topics>`, and the `update_memory` tool. Child sessions (subagents, workflow agents, Swarm workers) have `update_memory` stripped and reject direct calls (`403 memory_session_not_eligible`).
- **Per-Profile toggle**: disabling memory on a Profile suppresses injection and blocks writes/search/dream (`403 memory_disabled_for_profile`) without deleting `MEMORY.md` or `memory/<topic>.md`.
- **Missing file honesty**: if an already-initialized `MEMORY.md` is deleted externally, Helmx warns explicitly (`<memory_assets_missing>`) instead of silently recreating a blank file, while still injecting any existing `<memory_topics>`.

## Reading & Updating Memories (`update_memory` & `run_action`)

- **Write via `update_memory` tool** (`{ target?, mode: "append" | "replace" | "delete", description?, text? }`):
  - Omit `target` (or pass `"MEMORY.md"`) for L0 `MEMORY.md` (`append` | `replace`).
  - Pass a kebab-case slug as `target` (e.g. `"deploy-topology"`) for L1 `memory/<topic>.md` (`append` | `replace` with optional `description`, or `mode: "delete"` with no `text`/`description`).
  - Prefer `mode: "replace"` when updating or correcting existing rules; read an existing L1 topic via `builtin:memory.get` before replacing it so prior details are not overwritten.
- **DO store**: explicit remember/forget requests, durable behavioral corrections, user preferences/guardrails, recurring decisions, and non-derivable environment/troubleshooting pitfalls that will still matter 30 days later and cannot be read live from workspace code/docs or system tools (for long write-ups, save to `builtin:notes` and keep at most a short recall pointer in memory; reserve L1 topics for recurring domains, never one-off tasks).
- **DO NOT store**: task progress or completion status ("saved", "verified", "passed", "not yet triggered", "WIP"), one-off session deliverables/paths/summaries, facts already in workspace docs/code/git or queryable live via tools (e.g. existing workflows or files), self-referential meta-rules about maintaining memory, or secrets/credentials.
- **Read & search via `run_action`** (compatible with both normal mode and read-only `/plan` mode, and across remote nodes):
  - `builtin:memory.get` (`{ profileId?, topic? }`) — read L0 `MEMORY.md` + `topics[]` summary list, or read a specific L1 topic body (`topic`). (CLI: `helmx memory get --current [--topic <slug>] --json`)
  - `builtin:memory.search` (`{ profileId?, allProfiles?, query, limit? }`) — case-insensitive multi-term AND search across `MEMORY.md` and all `memory/<topic>.md`, returning `{ profileId?, query, results, hasMore }`. Set `allProfiles: true` (mutually exclusive with `profileId`) to search across all Profiles. (CLI: `helmx memory search --current --query "<str>" [--all-profiles] [--limit <n>] --json`)
  - `builtin:memory.set` (`{ profileId?, topic?, description?, text, mode?: "replace" | "append" }`) — write L0 `MEMORY.md` or an L1 topic. (CLI: `helmx memory set --current [--topic <slug>] [--description "<str>"] --text "<str>"`)
  - `builtin:memory.delete` (`{ profileId?, topic }`) — delete an L1 topic file. (CLI: `helmx memory delete --current --topic <slug>`)
  - `builtin:memory.configure` (`{ profileId?, enabled, text? }`) — toggle per-Profile memory on/off, optionally replacing `MEMORY.md`. (CLI: `helmx memory configure --current --enabled <true|false>`)
  - `builtin:memory.dream` (`{ profileId? }`) — trigger Dream consolidation immediately (`cli.timeoutMs: 0`). (CLI: `helmx memory dream --current`)
  - `builtin:memory.dream_status` (`{ profileId? }`) — inspect global schedule, `nextRunAt`, `running`, and per-Profile counts (`candidateCount`, `memoryChars`, `topicCount`, `lastRun`). (CLI: `helmx memory dream_status --json`)
  - `builtin:memory.dream_configure` (`{ enabled?, hour?, timezone? }`) — update global daily Dream schedule. (CLI: `helmx memory dream_configure --enabled <true|false> --hour <0-23> --timezone <IANA>`)

## Daily Dream Consolidation

- **Single-source turn collection (`turn_settled`)**: collects redacted human inputs (`<= 1,500` chars) plus bounded assistant excerpts (`<= 800` chars) strictly as read-only disambiguation context (never as an independent source of facts or task progress).
- **Triggers**: runs daily at `03:00` (configurable IANA timezone) AND triggers asynchronously in the background when pending candidates reach `>= 32` items or `>= 20,000` chars (with a 1-hour failure/conflict cooldown).
- **Conservative filter + active hygiene + single compaction repair round**: injects the exact L0 anti-ratchet budget `min(4000, max(3000, currentLength))` and L1 topic cap (`8,000` chars, `32` topics), treats no-op verbatim return as the normal outcome for routine turns, derives rules strictly from human intent/corrections/confirmations, strips stale task progress / duplicated workspace rules / self-referential meta-rules (deleting empty or obsolete writable topics), validates after `redact`, and runs one targeted compaction repair pass if Round 1 exceeds any size/count cap. Commits atomically across `MEMORY.md` and `memory/*.md` via single-lock combined-hash CAS (`conflict: true` if edited concurrently, candidates preserved).
