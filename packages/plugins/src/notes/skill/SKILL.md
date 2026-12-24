---
name: notes
description: Use when capturing quick thoughts or conversations into inbox/, searching or linking to notes and specific sections across vaults, inspecting backlinks or Git history, organizing inbox/ into topics/ and projects/, or retrieving knowledge from the personal Notes Vault.
managedByPlugin: builtin:notes
---

# Personal Notes

From any session, workflow, or terminal CLI — including inside a `notes` profile conversation (cwd bound to the default Vault) — **prefer structured `builtin:notes.*` actions (`run_action`) or `helmx notes *`** (`search`, `grep`, `read`, `create`, `edit`, `save`, `rename`, `delete`, etc.) across both the default Vault and any mounted external local or remote node folder vaults so FTS5 search indexing, backlinks, and optimistic CAS protection stay immediately consistent. (Inside a `notes` profile conversation, low-level kernel tools `bash`, `read`, `write`, and `edit` are also available for the default Vault, and any direct `.md` edits are reconciled into FTS5 when the turn settles.)

- `builtin:notes.vaults` (`helmx notes vaults`): list the default Vault (`id: "default"`) and all mounted external local/remote folder vaults with `{ id, label, nodeId, path, isDefault, exists, online }` (`idempotent: true`).
- `builtin:notes.add_vault` (`helmx notes add-vault <path> [--node-id <nodeId>] [--id <id>] [--label <label>]`): mount an existing local or online remote node directory as an equal-footing external Vault without auto-creating subdirectories or running `git init` (rejects duplicates/nested overlap on the same `nodeId` with `409 notes_vault_overlap`; same path on different nodes is allowed; enforces `Profile.restrictToCwd` same-node + lexical/canonical workspace containment when explicitly enabled on the caller's profile).
- `builtin:notes.update_vault` (`helmx notes update-vault <id> --label <label>`): update the display label of a mounted external Vault.
- `builtin:notes.remove_vault` (`helmx notes remove-vault <id>`): unlink an external Vault registration without deleting any files on disk.
- `builtin:notes.index` (`helmx notes index [--vault <id>] [--folder <dir>]`): scan a local or remote Vault (default `"default"`) via single-RPC tree snapshot and return `vault`, `nodeId`, `vaultDir`, `target`, `notes` (all visible Markdown notes ordered by `modifiedAt` descending), and `tree` (full or folder-scoped directory tree) (`idempotent: true`).
- `builtin:notes.search` (`helmx notes search <query> [--vault <id>] [--folder <dir>] [--limit <n>] [--offset <n>]`): run hybrid full-text FTS5 `trigram` + short-term `LIKE` search across mounted Vaults returning `{ hits, hasMore }`; each hit has `vault`, `nodeId`, `path`, a `snippet`, the raw file `line` of the first matching term (`endLine` only across lines; absent for title/path hits), the content `revision`, and a `target` with `&anchor=L<start>[-L<end>][&revision=<sha256>]` opening at the hit (`idempotent: true`).
- `builtin:notes.read` (`helmx notes read <path> [--vault <id>] [--offset <n>] [--limit <n>] [--editable]`): read a note's Markdown and backlinks. `backlinks` has one item per referencing link occurrence: `vault` / `path` / `title`, raw Markdown `line` (`endLine` when spanning lines), the reference `excerpt` and owning `heading` if any. Use `editable: true` for a bounded page of complete `line | text` rows and a file `revision`. Pass `nextOffset` as `offset` for the next page. Ordinary reads return verbatim Markdown when pagination is omitted and include the full-file `sha256`.
- `builtin:notes.grep` (`helmx notes grep <path> [query] [--vault <id>] [--queries <json>] [--ignore-case] [--context-lines <n>] [--max-matches <n>]`): search literal substring(s) (`query` or OR-matched `queries`, never regex) inside a single note and return exact 1-based line numbers with optional `before`/`after` context lines (`totalLines`, `matches`, `truncated`; `idempotent: true`). Use `search` to find which note, then `grep` + paginated `read` to jump straight to relevant sections.
- `builtin:notes.edit` (`helmx notes edit <path>`, see `--help` for flags): use `{oldText,newText}` for a unique exact replacement, `{start,end,newText}` for whole lines (empty `newText` deletes), `{before,text}` or `{after,text}` to insert, or `{start,end,oldText,newText}` for exact replacement inside a range. `start` and `end` are 1-based and inclusive. For all line operations pass the top-level `revision` from `read` with `editable: true`. Send Markdown without display line numbers. Combine 1–50 non-overlapping operations in `edits` against the same original snapshot. Overlap returns `409 notes_edit_overlap`. `replaceAll` respects identifier boundaries unless `allowEmbeddedMatch: true`. `append` adds a Markdown block at the end. `expectedSha256` can guard content-only replacements or appends. A stale `revision` returns `409 revision_conflict` with safe current context when available. Confirm the lines before retrying. Success returns the current revision, a bounded diff, and `replaced` to indicate whether the file changed.
- `builtin:notes.create` (`helmx notes create [--vault <id>] [--folder <dir>] [--title <title>] [--content <md>]`): atomically create a brand-new standard Markdown `.md` note inside a local or remote Vault without overwriting existing files (filename equals `<title>.md`, defaulting to `Untitled.md` with ` 2`/` 3` collision suffixes; empty `--folder` defaults to `inbox/YYYY-MM/` in the default Vault or the vault root in external vaults); returns `vault`, `nodeId`, `path`, and `target`.
- `builtin:notes.import` (`helmx notes import [sourcePath] [--artifact-id <id>] [--conversation-id <id>] [--node-id <id>] [--vault <id>] [--folder <dir>] [--title <title>]`): **prefer this over `create` whenever the Markdown/text already exists on disk or as a conversation artifact** — pass `sourcePath` (relative paths resolve against the current conversation `cwd` on its bound local or remote node) OR `artifactId` (mutually exclusive) to import the file verbatim and return compact metadata + `target` without echoing `content`.
- `builtin:notes.save` (`helmx notes save <path> --content <md> [--vault <id>] [--expected-sha256 <sha>]`): atomically save a `.md` note with optional optimistic CAS (`expectedSha256`) and secret redaction; returns `vault`, `nodeId`, `path`, `target`, and the persisted `content`.
- `builtin:notes.rename` (`helmx notes rename <path> [--title <title>] [--new-path <newPath>] [--vault <id>]`): atomically rename or move a `.md` note inside a Vault and automatically rewrite both incoming relative Markdown links and (on cross-folder moves) the moved note's own outgoing relative `.md` and `assets/` links; returns `{ vault, nodeId, oldPath, path, title, target, updatedLinks }`.
- `builtin:notes.delete` (`helmx notes delete <path> [--vault <id>] [--delete-orphan-assets] [--exclude-assets <json>]`): safely delete a single `.md` note inside a Vault, optionally deleting unreferenced orphan assets strictly under `assets/` (retaining shared assets or on incomplete scan, never touching non-`assets/` files).
- `builtin:notes.create_folder` (`helmx notes create-folder <path> [--vault <id>]`): create a visible folder inside a Vault (rejects reserved `assets`/hidden segments and `409 already_exists`).
- `builtin:notes.rename_folder` (`helmx notes rename-folder <path> --new-path <newPath> [--vault <id>]`): atomically rename or move a folder inside a Vault (rejects descendant cycles, collisions, and reserved segments), rewriting both outgoing and incoming relative links & asset paths across the Vault and preserving Git `--follow` history.
- `builtin:notes.delete_folder` (`helmx notes delete-folder <path> [--vault <id>] [--recursive] [--delete-orphan-assets]`): delete an empty folder (returns `409 folder_not_empty` with `{ noteCount, otherFileCount }` when non-empty unless `--recursive` is explicitly set, optionally cleaning exclusively-referenced orphan assets under `assets/`).
- `builtin:notes.capture_conversation` (`helmx notes capture [--conversation-id <id>] [--vault <id>] [--hint <text>] [--model <model>]`): silently distill a conversation via AI completion into a concise standard Markdown note in `inbox/YYYY-MM/` (or external vault root) with a trailing link `> 来源：[对话 #<id>](conversation:<id>?entry=<lastEntryId>)` (else plain `conversation:<id>`; `409 model_not_configured` if no model is configured). Material is the post-`/clear` history only (rewound turns dropped, head+middle+tail budgeted, omissions marked) plus tool call + clipped result pairs as verification evidence; the distiller is instructed to keep only the final state after reversals, label unconfirmed/failed turns as pending and write unsupported claims as 未验证, and the note appends `· 验证证据：[entry <id>](conversation:<id>?entry=<id>)（…）` for cited tool results (fetch one with `core:conversations.entry` for the raw output).
- `builtin:notes.history` (`helmx notes history <path> [--vault <id>] [--limit <n>]`): list read-only Git commit history for a single note across local or remote Vaults (`gitAvailable`, `canInitGit`, `isOwnRepo`, `entries`; `idempotent: true`).
- `builtin:notes.revision` (`helmx notes revision <path> --rev <sha> [--vault <id>]`): read historical Markdown text for a note at a verified hex commit SHA via read-only `git show` (never mutates working tree; restore via `save` with `expectedSha256`; `idempotent: true`).
- `builtin:notes.init_git` (`helmx notes init-git [--vault <id>]`): initialize a Git repository inside a Vault directory when not already inside a Git repository without staging or committing files.
- `builtin:notes.list_assets` (`helmx notes assets [--vault <id>] [--note-path <path>] [--include-references]`): list visible binary attachments under `assets/` or inspect attachments referenced by one note along with full-vault referencing note paths (`idempotent: true`).
- `builtin:notes.import_asset` (`helmx notes import-asset <sourcePath> [--vault <id>] [--filename <name>] [--note-path <path>]`): import a local regular file (`<= 20 MiB`, non-`.md`) into `assets/YYYY-MM/` of a local or remote Vault and optionally return a relative `markdownLink` for `notePath` (enforces `Profile.restrictToCwd` when enabled on the caller's profile).
- `builtin:notes.delete_asset` (`helmx notes delete-asset <path> [--vault <id>] [--force]`): safely delete a single binary attachment under `assets/` (rejects still-referenced assets with `409 notes_asset_in_use` unless `--force`).
- `builtin:notes.complete_notes` (`helmx notes complete_notes [--query <q>] [--limit <n>]`): query notes across all online vaults for composer `@` context-reference completion; `<note>#<section>` lists the best matching note's ATX sections as `#L<start>[-L<end>]` references with `&anchor=`/`&revision=` targets (`idempotent: true`).

All actions enforce strict Vault-relative POSIX path validation (`.md` notes for note actions; `assets/`-only non-`.md` files for asset write/delete actions, while `GET /assets` streams chunked binary downloads via `openBinaryStream` with magic-byte MIME sniffing and safe download headers), symlink escape blocking (`403 notes_path_escape`), ignored build/dependency directories (`node_modules`, `dist`, `build`, `target`, `vendor`, `__pycache__`, `.next`, `coverage`), and 0ms `409 node_offline` fail-fast whenever a target Vault's remote node is offline (never falling back to local, while preserving cached FTS5 rows until the node reconnects).

## Vault Layout

- `inbox/` — chronological quick captures (`inbox/YYYY-MM/<title>.md`).
- `topics/` — evergreen topic notes and reference summaries.
- `projects/` — ongoing project notes, decisions, and specifications.
- `assets/` — attachments and non-Markdown resources.

Ignore hidden directories such as `.git/` or `.obsidian/`.

## Quick Capture Rules (Anti-AI-Bloat)

1. **Filename = Title (single title source)**: name notes directly by their concise human-readable title (`inbox/YYYY-MM/<title>.md`, avoiding reserved filename characters `\/:*?"<>|`). Do NOT repeat the filename as a leading `# <title>` unless intentional.
2. **100% Pure Standard Markdown (Zero YAML)**: NEVER emit YAML frontmatter (`--- ... ---`), `title`, `tags`, `captured_at`, or `source` metadata blocks. Keep every note pure standard Markdown.
3. **Preserve short notes faithfully**: if the user's input is `<= 40` characters (a quick thought, quote, reminder) or a pure code/command snippet, NEVER expand it into verbose boilerplate sections ("背景 / 核心要点 / 行动建议"). Keep it crisp and faithful, fixing only obvious typos if helpful.
4. **Preserve raw input on long reorganizations**: when restructuring long spoken notes, clippings, or rambling thoughts into clear Markdown prose, append a trailing raw-record section in pure Markdown (NEVER raw HTML `<details>`):
   ```markdown
   ---

   ### 原始记录

   <用户原始输入原文>
   ```
5. **Standard Markdown links only**: ALWAYS link between notes using pure standard Markdown links (`[标题](../topics/spec.md)` within the same vault or `[标题](screen:builtin:notes/library?vault=<id>&path=<encoded>)` across vaults, and `[对话 #<id>](conversation:<id>)` for conversations) — NEVER write `[[WikiLink]]` syntax.

## Organizing & Deduplicating `topics/` and `projects/`

- Before creating any new file in `topics/` or `projects/`, ALWAYS search existing notes first with `builtin:notes.search` / `builtin:notes.index` (and `builtin:notes.grep` for intra-note line lookup). Prefer updating or appending to an existing matching document with `builtin:notes.edit` instead of creating duplicates.
- When asked to organize, merge, move, or archive notes from `inbox/`, inspect existing folders and related notes first, present a concrete plan (source paths, target docs, and proposed edits), and wait for user confirmation before moving or modifying files.

## Cross-Session & Long-Note Workflow (`read` + `grep` + `edit`)

- When reading or modifying notes from another workspace/session or delegating work to a subagent, pass explicit `{ vault, path, offset?, limit? }` coordinates so the receiver can directly call `builtin:notes.read`, `builtin:notes.grep`, and `builtin:notes.edit` without copying full note prose across prompts.
- For long notes or truncated `@` references, find the target with `builtin:notes.grep`, then inspect it with `builtin:notes.read` using `editable: true`, `offset`, and `limit`. Use the returned `revision` for line-based `builtin:notes.edit`. For `notes_edit_ambiguous`, read the surrounding lines and narrow the range or pass a more specific `oldText`. If editable mode cannot show a complete row, use an ordinary read and an exact text replacement.

## Citation & Preview Links

In chat, use the exact `target` returned by `builtin:notes.*`. In saved notes, use relative Markdown links within a vault and the Notes `screen:` target across vaults. Read [the citation guide](references/citation-links.md) for section anchors, chat references, and examples.
