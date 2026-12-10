---
name: notes
description: Use when capturing quick thoughts or conversations into inbox/, searching across vaults, inspecting backlinks or Git history, organizing inbox/ into topics/ and projects/, or retrieving knowledge from the personal Notes Vault.
managedByPlugin: builtin:notes
---

# Personal Notes

From any session, workflow, or terminal CLI — including inside a `notes` profile conversation (cwd bound to the default Vault) — **prefer structured `builtin:notes.*` actions (`run_action`) or `helmx notes *`** (`search`, `grep`, `read`, `create`, `edit`, `save`, `rename`, `delete`, etc.) across both the default Vault and any mounted external local or remote node folder vaults so FTS5 search indexing, backlinks, optimistic CAS protection, and `.md`-only Git auto-commit stay immediately consistent. (Inside a `notes` profile conversation, low-level kernel tools `bash`, `read`, `write`, and `edit` are also available for the default Vault, and any direct `.md` edits are reconciled into FTS5 and scheduled for Git auto-commit when the turn settles.)

- `builtin:notes.vaults` (`helmx notes vaults`): list the default Vault (`id: "default"`) and all mounted external local/remote folder vaults with `{ id, label, nodeId, path, isDefault, exists, online, autoCommit }` (`idempotent: true`; default Vault always has `autoCommit: true`).
- `builtin:notes.add_vault` (`helmx notes add-vault <path> [--node-id <nodeId>] [--id <id>] [--label <label>] [--auto-commit]`): mount an existing local or online remote node directory as an equal-footing external Vault without auto-creating subdirectories or running `git init` (`autoCommit` defaults to `false`; rejects duplicates/nested overlap on the same `nodeId` with `409 notes_vault_overlap`; same path on different nodes is allowed; enforces `Profile.restrictToCwd` same-node + lexical/canonical workspace containment when explicitly enabled on the caller's profile).
- `builtin:notes.update_vault` (`helmx notes update-vault <id> [--label <label>] [--auto-commit[=false]]`): update the display label and/or `.md`-only auto-commit setting of a mounted external Vault (at least one of `label` or `autoCommit` is required).
- `builtin:notes.remove_vault` (`helmx notes remove-vault <id>`): unlink an external Vault registration without deleting any files on disk.
- `builtin:notes.index` (`helmx notes index [--vault <id>] [--folder <dir>]`): scan a local or remote Vault (default `"default"`) via single-RPC tree snapshot and return `vault`, `nodeId`, `vaultDir`, `target`, `notes` (all visible Markdown notes ordered by `modifiedAt` descending), `tree` (full or folder-scoped directory tree), and `tags` (`idempotent: true`).
- `builtin:notes.search` (`helmx notes search <query> [--vault <id>] [--tag <tag>] [--folder <dir>] [--source-conversation-id <id>] [--limit <n>] [--offset <n>]`): run hybrid full-text FTS5 `trigram` + short-term `LIKE` search across mounted Vaults returning `{ hits, hasMore }` with ranked snippets; each hit includes `vault`, `nodeId`, `path`, and a ready-to-link `target` (`idempotent: true`).
- `builtin:notes.read` (`helmx notes read <path> [--vault <id>] [--offset <n>] [--limit <n>]`): read and parse a single Vault-relative `.md` note returning `vault`, `nodeId`, `path`, `target`, sole Markdown source `content` plus 1-based line pagination metadata (`totalLines`, `startLine`, `endLine`, `hasMore`), `title`, `tags`, `backlinks`, optional `sourceConversation`, and full-file `sha256` (`idempotent: true`). Omit `offset`/`limit` for verbatim full-file reads, or paginate long notes by 1-based raw line numbers (including YAML frontmatter).
- `builtin:notes.grep` (`helmx notes grep <path> [query] [--vault <id>] [--queries <json>] [--ignore-case] [--context-lines <n>] [--max-matches <n>]`): search literal substring(s) (`query` or OR-matched `queries`, never regex) inside a single note and return exact 1-based raw line numbers with optional `before`/`after` context lines (`totalLines`, `matches`, `truncated`; `idempotent: true`). Use `search` to find which note, then `grep` + paginated `read` to jump straight to relevant sections.
- `builtin:notes.edit` (`helmx notes edit <path> [--vault <id>] [--old-text <text>] [--new-text <text>] [--edits <json>] [--append <text>] [--expected-sha256 <sha>]`): apply targeted unique exact replacement (`oldText` + `newText`), atomic snapshot-based non-overlapping batch replacements (`edits`, 1-50, aligned with kernel `edit` with strict exact matching `fuzzy: false`; overlapping targets fail atomically with `409 notes_edit_overlap`), or three-segment-aware body-end `append` (inserting before any trailing `### 原始记录` divider while preserving BOM and LF/CRLF) under a single-file unified lock with optional optimistic CAS (`expectedSha256`); returns compact `{ vault, nodeId, path, target, sha256, modifiedAt, size, totalLines, appliedEdits }` without echoing full `content`.
- `builtin:notes.create` (`helmx notes create [--vault <id>] [--folder <dir>] [--title <title>] [--content <md>] [--tags <json>]`): atomically create a brand-new `.md` note inside a local or remote Vault without overwriting existing files (filename equals `<title>.md`, defaulting to `Untitled.md` with ` 2`/` 3` collision suffixes; zero YAML frontmatter unless `--tags` is provided; empty `--folder` defaults to `inbox/YYYY-MM/` in the default Vault or the vault root in external vaults); returns `vault`, `nodeId`, `path`, and `target`.
- `builtin:notes.import` (`helmx notes import [sourcePath] [--artifact-id <id>] [--conversation-id <id>] [--node-id <id>] [--vault <id>] [--folder <dir>] [--title <title>] [--tags <json>]`): **prefer this over `create` whenever the Markdown/text already exists on disk or as a conversation artifact** — pass `sourcePath` (relative paths resolve against the current conversation `cwd` on its bound local or remote node) OR `artifactId` (mutually exclusive) to import the file losslessly without re-emitting full Markdown text; preserves existing YAML frontmatter while merging optional `tags` and recording `source: helmx://conversation/<id>` provenance when called from a conversation, and returns compact metadata + `target` deep-link without echoing full `content`.
- `builtin:notes.save` (`helmx notes save <path> --content <md> [--vault <id>] [--expected-sha256 <sha>]`): atomically save a `.md` note with optional optimistic CAS (`expectedSha256`) and secret redaction; returns `vault`, `nodeId`, `path`, `target`, and the persisted `content`.
- `builtin:notes.rename` (`helmx notes rename <path> [--title <title>] [--new-path <newPath>] [--vault <id>]`): atomically rename or move a `.md` note inside a Vault and automatically rewrite both incoming relative Markdown links and (on cross-folder moves) the moved note's own outgoing relative `.md` and `assets/` links; returns `{ vault, nodeId, oldPath, path, title, target, updatedLinks }`.
- `builtin:notes.delete` (`helmx notes delete <path> [--vault <id>] [--delete-orphan-assets] [--exclude-assets <json>]`): safely delete a single `.md` note inside a Vault, optionally deleting unreferenced orphan assets strictly under `assets/` (retaining shared assets or on incomplete scan, never touching non-`assets/` files).
- `builtin:notes.create_folder` (`helmx notes create-folder <path> [--vault <id>]`): create a visible folder inside a Vault (rejects reserved `assets`/hidden segments and `409 already_exists`).
- `builtin:notes.rename_folder` (`helmx notes rename-folder <path> --new-path <newPath> [--vault <id>]`): atomically rename or move a folder inside a Vault (rejects descendant cycles, collisions, and reserved segments), rewriting both outgoing and incoming relative links & asset paths across the Vault and preserving Git `--follow` history.
- `builtin:notes.delete_folder` (`helmx notes delete-folder <path> [--vault <id>] [--recursive] [--delete-orphan-assets]`): delete an empty folder (returns `409 folder_not_empty` with `{ noteCount, otherFileCount }` when non-empty unless `--recursive` is explicitly set, optionally cleaning exclusively-referenced orphan assets under `assets/`).
- `builtin:notes.capture_conversation` (`helmx notes capture [--conversation-id <id>] [--vault <id>] [--hint <text>] [--model <model>]`): silently distill a conversation (post-`/clear`, head+middle+tail budgeted) via AI completion into a concise Markdown note in `inbox/YYYY-MM/` (or external vault root) with `source: helmx://conversation/<id>` frontmatter provenance (`409 model_not_configured` if no model is configured).
- `builtin:notes.history` (`helmx notes history <path> [--vault <id>] [--limit <n>]`): list read-only Git commit history for a single note across local or remote Vaults (`gitAvailable`, `canInitGit`, `autoCommit`, `isOwnRepo`, `entries`; `idempotent: true`).
- `builtin:notes.revision` (`helmx notes revision <path> --rev <sha> [--vault <id>]`): read historical Markdown text for a note at a verified hex commit SHA via read-only `git show` (never mutates working tree; restore via `save` with `expectedSha256`; `idempotent: true`).
- `builtin:notes.init_git` (`helmx notes init-git [--vault <id>]`): initialize a Git repository inside a Vault directory when not already inside a Git repository and commit initial visible `.md` baseline (does not automatically enable `autoCommit` on external Vaults).
- `builtin:notes.rewrite_selection` (`helmx notes rewrite`): generate a transient AI rewrite proposal (`concise`, `polish`, `bullets`, or custom `instruction`) for a selected Markdown passage via stateless host `completeText` without modifying disk (`idempotent: true`).
- `builtin:notes.list_assets` (`helmx notes assets [--vault <id>] [--note-path <path>] [--include-references]`): list visible binary attachments under `assets/` or inspect attachments referenced by one note along with full-vault referencing note paths (`idempotent: true`).
- `builtin:notes.import_asset` (`helmx notes import-asset <sourcePath> [--vault <id>] [--filename <name>] [--note-path <path>]`): import a local regular file (`<= 20 MiB`, non-`.md`) into `assets/YYYY-MM/` of a local or remote Vault and optionally return a relative `markdownLink` for `notePath` (enforces `Profile.restrictToCwd` when enabled on the caller's profile).
- `builtin:notes.delete_asset` (`helmx notes delete-asset <path> [--vault <id>] [--force]`): safely delete a single binary attachment under `assets/` (rejects still-referenced assets with `409 notes_asset_in_use` unless `--force`).
- `builtin:notes.complete_notes` (`helmx notes complete_notes [--query <q>] [--limit <n>]`): query notes across all online vaults for composer `@` context-reference completion (`idempotent: true`).

All actions enforce strict Vault-relative POSIX path validation (`.md` notes for note actions; `assets/`-only non-`.md` files for asset write/delete actions, while `GET /assets` streams chunked binary downloads via `openBinaryStream` with magic-byte MIME sniffing and safe download headers), symlink escape blocking (`403 notes_path_escape`), ignored build/dependency directories (`node_modules`, `dist`, `build`, `target`, `vendor`, `__pycache__`, `.next`, `coverage`), and 0ms `409 node_offline` fail-fast whenever a target Vault's remote node is offline (never falling back to local, while preserving cached FTS5 rows until the node reconnects).

## Vault Layout

- `inbox/` — chronological quick captures (`inbox/YYYY-MM/<title>.md`).
- `topics/` — evergreen topic notes and reference summaries.
- `projects/` — ongoing project notes, decisions, and specifications.
- `assets/` — attachments and non-Markdown resources.

Ignore hidden directories such as `.git/` or `.obsidian/`.

## Quick Capture Rules (Anti-AI-Bloat)

1. **Filename = Title (single title source)**: name notes directly by their concise human-readable title (`inbox/YYYY-MM/<title>.md`, avoiding reserved filename characters `\/:*?"<>|`). Do NOT write `title` or `captured_at` into YAML frontmatter, and do NOT repeat the filename as a leading `# <title>` unless intentional.
2. **Zero-YAML by Default**: keep plain notes pure Markdown with NO YAML frontmatter. Emit minimal YAML frontmatter ONLY when `tags` or `/capture` `source` metadata is needed, always double-quoting strings and array items:
   ```markdown
   ---
   tags: ["标签1", "标签2"]
   ---
   ```
4. **Preserve short notes faithfully**: if the user's input is `<= 40` characters (a quick thought, quote, reminder) or a pure code/command snippet, NEVER expand it into verbose boilerplate sections ("背景 / 核心要点 / 行动建议"). Keep it crisp and faithful, fixing only obvious typos if helpful.
5. **Preserve raw input on long reorganizations**: when restructuring long spoken notes, clippings, or rambling thoughts into clear Markdown prose, append a trailing raw-record block in pure Markdown (NEVER raw HTML `<details>`):
   ```markdown
   ---

   ### 原始记录

   <用户原始输入原文>
   ```
6. **Standard Markdown links only**: ALWAYS link between notes using pure standard Markdown links (`[标题](../topics/spec.md)` within the same vault or `[标题](screen:builtin:notes/library?vault=<id>&path=<encoded>)` across vaults) — NEVER write `[[WikiLink]]` syntax.

## Organizing & Deduplicating `topics/` and `projects/`

- Before creating any new file in `topics/` or `projects/`, ALWAYS search existing notes first with `builtin:notes.search` / `builtin:notes.index` (and `builtin:notes.grep` for intra-note line lookup). Prefer updating or appending to an existing matching document with `builtin:notes.edit` instead of creating duplicates.
- When asked to organize, merge, move, or archive notes from `inbox/`, inspect existing folders, tags, and related notes first, present a concrete plan (source paths, target docs, and proposed edits), and wait for user confirmation before moving or modifying files.

## Cross-Session & Long-Note Workflow (`read` + `grep` + `edit`)

- When reading or modifying notes from another workspace/session or delegating work to a subagent, pass explicit `{ vault, path, offset?, limit? }` coordinates so the receiver can directly call `builtin:notes.read`, `builtin:notes.grep`, and `builtin:notes.edit` without copying full note prose across prompts.
- For long notes (or truncated `@` note references): locate target lines with `builtin:notes.grep` (`query` or `queries`), inspect bounded slices with `builtin:notes.read` (`offset`, `limit`), and apply surgical updates or body-end additions with `builtin:notes.edit` (prefer `edit` over rewriting the entire document with `save`; if `notes_edit_ambiguous` reports multiple line numbers, read surrounding lines and pass a more specific `oldText`).

## Citation & Preview Links

1. **In chat replies (any conversation, workspace, remote node, or `@notes` subagent)**: whenever you create, update, read, capture, or find a note via `builtin:notes.*`, link to it directly using the verbatim `target` field returned by the action: `[标题](<target>)` (for example `[标题](screen:builtin:notes/library?vault=archive&path=...)`). It opens the original note natively in the Notes Library across workspaces and remote nodes — NEVER guess cwd-relative paths in non-notes conversations, NEVER hand-encode URLs, and NEVER work around cross-session note links with `register_artifact` copies.
2. **In a top-level `notes` conversation when editing directly via low-level file tools (`write` / `edit`)**: you may use either a workspace-relative Markdown link (`[标题](inbox/2026-04/20260412-1030-slug.md)`) or the `screen:builtin:notes/library?path=<encoded>` target link.
3. **Inside saved `.md` note files (disk portability boundary)**: ALWAYS keep same-vault note-to-note links as standard relative Markdown paths (`[标题](../topics/spec.md)`) so vaults remain portable in Git/Obsidian; use `screen:builtin:notes/library?vault=<id>&path=<encoded>` inside note bodies only for cross-vault links.
