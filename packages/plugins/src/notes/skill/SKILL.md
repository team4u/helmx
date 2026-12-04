---
name: notes
description: Use when capturing quick thoughts into inbox/, organizing or deduplicating topics/ and projects/ documents, or retrieving knowledge from the personal Notes Vault.
managedByPlugin: builtin:notes
---

# Personal Notes & Quick Captures

Inside a `notes` profile conversation (cwd bound to the Vault), manage Markdown files directly with standard file tools (`glob`, `grep`, `read`, `write`, `edit`). From any session, workflow, or terminal CLI (including conversations bound to other workspaces), you can also access the local Notes Vault via structured `builtin:notes.*` actions (`run_action`) or `helmx notes *`:

- `builtin:notes.index` (`helmx notes index`): scan the local Vault and return `vaultDir`, `notes` (all visible Markdown notes ordered by `modifiedAt` descending), `tree` (full directory tree including `inbox/`, `topics/`, and `projects/`), and `tags` (`idempotent: true`).
- `builtin:notes.read` (`helmx notes read <path>`): read and parse a single Vault-relative `.md` note including `title`, `body`, `rawRecord`, `tags`, and `sha256` (`idempotent: true`).
- `builtin:notes.create` (`helmx notes create [--folder <dir>] [--title <title>] [--content <md>] [--tags <json>]`): atomically create a brand-new `.md` note inside the Vault without overwriting existing files (auto-suffixes `-2`, `-3` on collision; defaults to `inbox/YYYY-MM/`).
- `builtin:notes.save` (`helmx notes save <path> --content <md> [--expected-sha256 <sha>]`): atomically save a `.md` note with optional optimistic CAS (`expectedSha256`) and secret redaction.
- `builtin:notes.delete` (`helmx notes delete <path> [--delete-orphan-assets] [--exclude-assets <json>]`): safely delete a single `.md` note inside the Vault, optionally deleting unreferenced orphan assets under `assets/` (retaining shared assets or on incomplete scan).
- `builtin:notes.list_assets` (`helmx notes assets [--note-path <path>] [--include-references]`): list visible binary attachments under `assets/` or inspect attachments referenced by one note along with full-vault referencing note paths (`idempotent: true`).
- `builtin:notes.import_asset` (`helmx notes import-asset <sourcePath> [--filename <name>] [--note-path <path>]`): import a local regular file (`<= 20 MiB`, non-`.md`) into `assets/YYYY-MM/` and optionally return a relative `markdownLink` for `notePath`.
- `builtin:notes.delete_asset` (`helmx notes delete-asset <path> [--force]`): safely delete a single binary attachment under `assets/` (rejects still-referenced assets with `409 notes_asset_in_use` unless `--force`).

All actions enforce strict Vault-relative POSIX path validation (`.md` notes for note actions; `assets/`-only non-`.md` files for asset actions), symlink escape blocking, and explicit `501 notes_remote_node_unsupported` if the `notes` profile is bound to a non-local node.

## Vault Layout

- `inbox/` — chronological quick captures (`inbox/YYYY-MM/YYYYMMDD-HHmm-<slug>.md`).
- `topics/` — evergreen topic notes and reference summaries.
- `projects/` — ongoing project notes, decisions, and specifications.
- `assets/` — attachments and non-Markdown resources.

Ignore hidden directories such as `.git/` or `.obsidian/`.

## Quick Capture Rules (Anti-AI-Bloat)

1. **Path & filename**: write quick captures to `inbox/YYYY-MM/YYYYMMDD-HHmm-<slug>.md` using a short readable slug (ASCII kebab-case or concise Chinese words, no spaces).
2. **Safe YAML Frontmatter**: always double-quote string values and tag array entries so colons, quotes, or brackets never break parsing:
   ```markdown
   ---
   title: "简短明确的标题"
   tags: ["标签1", "标签2"]
   captured_at: "2026-04-12T10:30:00+08:00"
   ---
   ```
3. **Preserve short notes faithfully**: if the user's input is `<= 40` characters (a quick thought, quote, reminder) or a pure code/command snippet, NEVER expand it into verbose boilerplate sections ("背景 / 核心要点 / 行动建议"). Keep it crisp and faithful, fixing only obvious typos if helpful.
4. **Preserve raw input on long reorganizations**: when restructuring long spoken notes, clippings, or rambling thoughts into clear Markdown prose, append a trailing raw-record block in pure Markdown (NEVER raw HTML `<details>`):
   ```markdown
   ---

   ### 原始记录

   <用户原始输入原文>
   ```

## Organizing & Deduplicating `topics/` and `projects/`

- Before creating any new file in `topics/` or `projects/`, ALWAYS search existing notes first with `glob` and `grep`. Prefer updating or appending to an existing matching document instead of creating duplicates.
- When asked to organize, merge, move, or archive notes from `inbox/`, present a concrete plan (source paths, target docs, and proposed edits) and wait for user confirmation before moving, modifying, or deleting files.

## Citation & Preview Links

1. **In a top-level `notes` conversation**: put a workspace-relative Markdown link on the first line of your reply (for example `[标题](inbox/2026-04/20260412-1030-slug.md)`) so Helmx activates the inline file preview pill.
2. **When invoked as `@notes` subagent from another workspace/session**: quote and synthesize the key conclusions directly in your reply. When the caller needs to preview the complete original note across conversations, call `register_artifact` on the note file and include `[标题](artifact:<id>)` in your response.
