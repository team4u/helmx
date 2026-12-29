# Custom Skill Authoring Reference

Skills are operation manuals the model loads on demand; keep `SKILL.md` short and put details in `references/`.

## Storage locations & priority

Same-name resolution uses managed skills first, then project skills, then remote execution-node skills (`~/.helmx/skills` before `~/.agents/skills`), then Hub global skills (`<dataDir>/skills` before `~/.agents/skills`). Each reference or companion file is read from the selected skill bundle.

- Hub global custom skills live under `~/.helmx/skills/<id>/` (or `$HELMX_DATA_DIR/skills/<id>/` when `HELMX_DATA_DIR` is configured). Bash running on a remote node must not treat the local `~/.helmx` as the Hub's asset directory.
- Project skills live in `.helmx/skills/<id>/` or `.agents/skills/<id>/` on the conversation's node. Helmx searches from the conversation's `cwd` up to the nearest Git root. A closer directory wins, with `.helmx/skills` first at each level. Outside Git, discovery stays at `cwd`. Restricted sessions keep project skill discovery inside their workspace.
- A project skill directory can be a symlink. File reads stay within the resolved skill directory and honor the session's workspace restrictions.
- System-managed skills (`managedByPlugin: core:*` or `builtin:*`) are overwritten on boot and cannot be mutated via skill write APIs; create custom skills to extend.

## Bundle layout & SKILL.md skeleton

```
~/.helmx/skills/deploy-playbook/
  SKILL.md              # required: frontmatter + index-level body
  references/
    rollback.md         # on-demand drill-down files (nested subdirs allowed)
    db-migrate.md
  workflows/            # optional: companion JS workflows executed via workflow plugin
    review.js
```

`SKILL.md` skeleton:

```markdown
---
name: deploy-playbook
description: Release process playbook (the model decides when to load by this sentence)
---

# Release Process

Read the reference files first when a scenario matches:

- references/rollback.md: rollback steps
- references/db-migrate.md: database migration
```

## Companion workflows inside a skill bundle

- Skills can ship deterministic JS workflow modules under `workflows/<name>.js` alongside `SKILL.md` and `references/`.
- `core:skills.save` `references` accepts any safe relative path inside the skill bundle (for example `"workflows/review.js"`), so a skill and its companion workflow can be authored and distributed together atomically.
- Reference a skill-bundled workflow directly from `SubagentWorkflow({ skill: { skillId: "<id>", path: "workflows/review.js" } })` or register a reusable workflow entry via `builtin:workflow.save({ skill: { skillId: "<id>", path: "workflows/review.js" } })`.

## Key rules & verification

- The `id` directory name must match `[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`.
- Sub-file paths (e.g. inside `references/` or `workflows/`) forbid absolute paths, `..`, backslashes, and symlinks (strictly validated; max 256 KiB per file).
- Set `disable-model-invocation: true` in frontmatter to omit a skill from automatic discovery. Omit it or use `false` for normal discovery. Other values are invalid. Use an omitted skill only on explicit user request or when active instructions reference it. `/skill:<id>` and `load_skill` still work within the existing scope. This flag does not restrict access. Reference another skill by ID with `load_skill({ skillId: "other-skill" })`, never by a `../` path.
- Custom skills must NOT declare `managedByPlugin` in frontmatter.
- Prefer `run_action` with `core:skills.save` (`{ id, skillMd, references? }`) and `core:skills.delete` (`{ id }`) to create/update/remove Hub global custom skills atomically (equivalent terminal CLI: `helmx skills save <id> ...` and `helmx skills delete <id>`).
- The `description` decides triggering — write it concretely and scenario-specific; keep details out of `SKILL.md` and let the index point to `references/*.md`.
- After writing, verify recognition with `helmx skills list [--current]` and readability with `helmx skills read <id> [--current]`.
- Human inputs starting with one or more leading `/skill:<id>` tokens (e.g. `/skill:a /skill:b <message>`, at most 5) automatically inline each `SKILL.md` (and its `<skill_files>` reference index) in order into the first turn's model context without needing a separate `load_skill` call; nested `references/*` files are still loaded on demand via `load_skill({ skillId, path })`.
