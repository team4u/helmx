/**
 * Kernel-owned `helmx-cli` managed skill (`managedByPlugin: core:host`).
 *
 * Layer 1 (SKILL.md): helmx CLI golden rules, core command landscape, and references drill-down index.
 * Layer 2 (references/skill-authoring.md): custom skill authoring manual,
 * loaded on demand via `load_skill({ skillId: "helmx-cli", path: "references/skill-authoring.md" })`.
 *
 * Stored as compiled TypeScript modules inside `@helmx/kernel` so `tsc -b`, incremental
 * `pruneDist`, and `@helmx/payload` (`kernel.tgz`) ship the assets uniformly across dev and dist.
 */
import type { SkillBundleAsset } from '@helmx/protocol'
import { renderSkillTemplate } from './template.js'

export const HELMX_CLI_SKILL_ID = 'helmx-cli'
export const HELMX_CLI_SKILL_OWNER = 'core:host'

const HELMX_CLI_SKILL_TEMPLATE = `---
name: {{SKILL_ID}}
description: "Use when managing models, providers, plugins, or approval asks via core:* actions, running CLI-only helmx commands (plugins install/build, providers/credentials/auth, watch, api, Hub lifecycle), or authoring custom skills. Prefer run_action over bash when an action exists."
managedByPlugin: {{MANAGED_BY}}
---

# Helmx Host Governance & CLI Quick Reference

## Environment and CLI ground rules

1. **Action-first inside Agent turns (never shell out when an action exists)**: NEVER run \`helmx\` via \`bash\` when an equivalent \`core:*\` or plugin action exists — call \`run_action\` directly (JSON Schema validation, structured JSON output, and kernel safety guards). Discover reachable actions live via \`run_action({ discover: true, pluginId?: "<pluginId>", query?: "<keyword>" })\` (e.g. \`pluginId: "core:"\`, \`pluginId: "builtin:"\`), and inspect full schemas read-only via \`run_action({ actionId, describe: true })\`. Reserve \`helmx\` CLI in \`bash\` strictly for CLI-only operations (\`plugins install/update/remove/init/types/build\`, \`nodes issue\`, \`nodes forward\`, \`providers/*\`, \`credentials/*\`, \`auth/*\`, \`env exec\`, \`artifacts get/put\`, \`conversations file/watch\`, \`events watch\`, \`helmx api\`, or Hub lifecycle) or terminal scripts for the user.
2. Managed \`bash\` provides \`helmx\` (PATH-first) and session environment variables (usually no manual login needed):
   - \`HELMX_ENV\` (\`1\`), \`HELMX_HUB_URL\`, \`HELMX_TOKEN\` (managed secret token — never print or put in prompts).
   - \`HELMX_CONVERSATION_ID\`, \`HELMX_CWD\`, \`HELMX_NODE_ID\`, \`HELMX_DATA_DIR\` (local only).
   - \`HELMX_EXECUTION_SCOPE\`: stable namespace per Hub/conversation/node/cwd for explicitly naming external tool sessions (not a sandbox).
3. Always pass \`--json\` when parsing CLI output programmatically, and \`--current\` where supported to target \`HELMX_CONVERSATION_ID\`.
4. Self-introspection first: in-session, use \`<available_actions>\`, \`run_action({ discover: true, pluginId?: "<pluginId>", query?: "<keyword>" })\`, \`run_action({ actionId, describe: true })\`, and \`core:plugins.config_get\`. In a terminal, use \`helmx --help\`, \`helmx actions list --json\`, and \`helmx plugins config <id> --json\`.
5. \`helmx send\` supports \`--when-busy steer|followUp|reject\` (default \`steer\`), \`--when-pending-ask supersede|reject\` (default \`supersede\`), and \`--wait\`.

## Core Actions & CLI command landscape (all support --json)

### Auth, status & local Hub lifecycle (CLI-only)
- **CLI-only (\`action: false\` / host lifecycle)**: \`helmx status\`, \`helmx doctor\`, \`helmx setup [--password <pwd>]\`, \`helmx login [--password <pwd>]\`.
- **Hub daemon/service**: \`helmx start [-d] [--channel <tag>] [--port <n>]\`, \`helmx stop\`, \`helmx restart\`, \`helmx update [--check] [--channel <tag>] --json\`, \`helmx service <install|uninstall|status>\`. Run outside active Helmx turns.

### Conversations
- **In-session (Action-first)**: load the \`conversations\` skill and call \`core:conversations.*\` via \`run_action\`. Reserve CLI for terminal scripts and CLI-only commands (\`helmx conversations watch\`, \`helmx events watch\`, \`helmx conversations file\`, \`helmx ask\`).
- **Terminal CLI reference**:
  - \`helmx conversations list [--profile <id>] [--status <s>] [--tag <t>] [--owned-by human|helmx|all] [--level top|all] [--parent <id>] [--limit N] [--cursor <c>]\`
  - \`helmx conversations get [id] [--current] [--limit N | --turns N] [--cursor <c> | --around-entry-id <id>] [--view summary|compact|full]\` / \`helmx conversations entry [id] <entryId> [--current]\` / \`helmx conversations grep [id...] [--current] [--pattern <text>] [--tool-name <name>] [--tool-phase call|result] [--is-error] [--after-reset-only] [--limit N] [--cursor <c>]\` / \`helmx conversations file [id] <path> [--current] [--output <path>]\` (CLI-only workspace file read)
  - \`helmx conversations create [--title <t>] [--profile-id <id>] [--node <nodeId>] [--cwd <dir>] [--model <m>] [--tags <t>] [--parent-conversation-id <id>]\` / \`helmx conversations update <id> ...\` / \`helmx conversations runtime-model [id] [--current] --model <m|null> [--thinking <l>] [--reset-on-run-end]\`
  - \`helmx conversations reset [id] [--current] [--handoff <text>]\` / \`helmx conversations compact [id] [--current] [--instructions <text>]\` / \`helmx conversations fork [id] [--current] [--entry-id <n>] [--title <t>]\` / \`helmx conversations delete [id...] [--current]\`
  - \`helmx send [id | --current] ["<text>"] [--references <json> | --references-file <path|->] [--model <m>] [--thinking <l>] [--model-scope nextTurn|session] [--wait] [--when-busy ...]\` / \`helmx ask "<text>"\` (CLI-only) / \`helmx conversations withdraw [id] [--current] --submission-id <n>\` / \`helmx conversations promote [id] [--current] --submission-id <n>\` / \`helmx conversations queued-input [id] [--current] --submission-id <n>\` / \`helmx conversations continue [id] [--current] [--wait]\` / \`helmx conversations rewrite [id] [--current] --entry-id <n> --expected-state-seq <n> --text <text> [--wait]\` / \`helmx conversations watch <id> [--timeout <ms>] [--quiet]\` (CLI-only, never self) / \`helmx abort [id] [--current]\` / \`helmx events watch\` (CLI-only)
  - \`helmx search <query> [--profile <id>] [--owned-by human|helmx] [--top-level] [--limit <n>] [--max-per-conversation <1..20>]\` / \`helmx omnibox search <query> [--surface <kind>] [--plugin <id>] [--screen <id>] [--profile <id>] [--entity <id>] [--surface-params <json>] [--context-only] [--limit <n>] [--locale en|zh-CN] [--conversation <id> | --current]\` / \`helmx omnibox suggest --surface <kind> [--plugin <id>] [--screen <id>] [--profile <id>] [--entity <id>] [--surface-params <json>] [--limit <n>] [--locale en|zh-CN] [--conversation <id> | --current]\` (CLI-only)

### Profiles, templates, and skills
- **In-session (Action-first)**: load the \`profiles\` skill for \`core:profiles.*\`; for global prompt templates call \`core:templates.list\`, \`core:templates.save\`, and \`core:templates.delete\`. For skills, use \`load_skill\` for current-conversation loading, or call \`core:skills.list\`, \`core:skills.catalog\`, and \`core:skills.read\` for explicit node/workspace inspection; author or remove custom Hub skills via \`core:skills.save\` and \`core:skills.delete\` (rejects \`managedByPlugin\` spoofing, managed skills, and read-only external roots), and manage companion skill kits via \`core:skills.kits_status\`, \`core:skills.kits_record\`, and \`core:skills.kits_export\` (served by the \`builtin:skill-kits\` plugin: \`409 plugin_disabled\` while it is disabled; load the \`skill-kits\` skill for the SOP).
- **Terminal CLI reference**:
  - \`helmx profiles list\` / \`helmx profiles get <id>\` / \`helmx profiles create [id] --name/--model/--thinking/--node/--cwd/--tags/--restrict-to-cwd/--system[-file]/--skills/--all-skills/--starters/--input <json>\` / \`helmx profiles update <id> ...\` / \`helmx profiles delete <id>\`
  - \`helmx templates list\` / \`helmx templates save <id> --label <title> --prompt <text> [--model <provider/model|tier/id>] [--thinking <level>] [--model-scope nextTurn|session]\` / \`helmx templates delete <id>\`
  - \`helmx preferences ui [--input <json>] [--pin <plugin/screen>...] [--unpin <plugin/screen>...] [--order <a,b,...>] [--reset]\` (\`core:preferences.ui_get\` / \`core:preferences.ui_update\`)
  - \`helmx skills list\` / \`helmx skills read <id> [--path references/xxx.md]\`: supports \`--current\` or \`--node <id> [--cwd <dir>]\` (mutually exclusive), merging with same-name priority Hub > ~/.agents/skills (Hub) > node ~/.helmx/skills > node ~/.agents/skills > workspace \`.helmx/skills\`. System-managed skills are overwritten on boot; create custom skills to extend.
  - \`helmx skills save <id> [--skill-md <text> | --skill-md-file <path>] [--references <json>] [--reference-file <rel=path>] [--input <json>]\` / \`helmx skills delete <id>\`: manage Hub custom skills in \`<dataDir>/skills/<id>\` (rejects managed skills and never touches read-only \`~/.agents/skills\` or remote node skills).
  - \`helmx skills kits [--current | --node <id> [--cwd <dir>]]\` / \`helmx skills kits-record <id> [--remove] [--profile <id>] [--template <id>] [--plugin <id>] [--current | --node <id> [--cwd <dir>]]\` / \`helmx skills export-kit <outDir> [--skill-id <id>] [--profile <id>] [--template <id>] [--plugin <id[:bundle|source|reference]>] [--with-skills] [--allow-suspected-secrets]\`: inspect companion skill kit sync diffs, record/clear baselines, and export sanitized Skill kits to a local directory.

### Models and gateways
- **In-session \`run_action\` (\`core:models.*\`, Action-first)**: \`core:models.list\`, \`core:models.providers\` (sanitized summaries), \`core:models.refresh\`, \`core:models.test\`, \`core:models.default_get\`, \`core:models.default\`, \`core:models.filter\` (disable set).
- **CLI-only (\`action: false\`)**: \`providers.*\` and \`credentials.*\` are never exposed as \`core:*\` actions.
- **Terminal CLI reference**:
  - \`helmx models list\` / \`helmx models default [--set <provider/model>] [--thinking <level>] [--model-thinking <provider/model=level>] [--compaction <provider/model>] [--compaction-thinking <level>]\` / \`helmx models providers\` / \`helmx models refresh [--provider <id>] [--providers <list>] [--force]\` / \`helmx models test <provider>\` / \`helmx models filter [--provider <id> [--disable <modelId>... | --clear]]\`
  - \`helmx providers list\` / \`helmx providers set --input <json>\` (CLI-only, zero secrets) / \`helmx credentials list\` / \`helmx credentials set <id> [--value <value>]\` / \`helmx credentials delete <id>\` (CLI-only)

### Nodes and cross-machine execution
- **In-session (Action-first)**: load the \`nodes\` skill for full node inspection, enrollment, upgrade, and forwarding runbooks via \`core:nodes.*\`.
- **Terminal CLI reference**: \`helmx nodes list\` / \`helmx nodes endpoints\` / \`helmx nodes dirs <nodeId> [--path <dir>] [--include-files]\` / \`helmx nodes issue <nodeId> [--hub <url>]\` (CLI-only one-time token) / \`helmx nodes remove <nodeId>\` / \`helmx nodes upgrade <nodeId> [--check]\` / \`helmx nodes retry-upgrade <nodeId>\` / \`helmx nodes forward [<nodeId> | --current] <[listenHost:]listenPort> <[targetHost:]targetPort>\` (CLI-only foreground listener) / \`helmx nodes forwards\` / \`helmx nodes forward-inspect <forwardId>\` / \`helmx nodes forward-stop <forwardId>\` / \`helmx env exec [--node <id>] [--cwd <dir>] [--timeout <ms>] [--stream] [--current] -- <command...>\` (CLI-only).

### Plugins and actions
- **In-session \`run_action\` (\`core:plugins.*\`, Action-first)**: read-only \`core:plugins.list\`, \`core:plugins.config_catalog\`, \`core:plugins.manifest\`, \`core:plugins.doc\`, \`core:plugins.config_get\`, \`core:plugins.doctor\`; mutating \`core:plugins.config_set\`, \`core:plugins.enable\`, \`core:plugins.disable\`, \`core:plugins.reload\`, \`core:plugins.rescan\`.
- **CLI-only**: \`helmx plugins install/update/remove\` (\`action: false\`), local \`helmx plugins init/types/build\`, \`helmx plugins client\`, and continuous \`helmx plugins doc ... --watch\`.
- **Terminal CLI reference**:
  - \`helmx plugins list\` / \`helmx plugins config-catalog\` / \`helmx plugins manifest <id>\` / \`helmx plugins enable <id>\` / \`helmx plugins disable <id> [--force]\` (409 \`plugin_in_use\` allows \`--force\`; \`liveTasks\` still block) / \`helmx plugins config <id> [--input <json>] [--set k=v] [--unset <key>]\` / \`helmx plugins client <id>\`
  - \`helmx plugins doctor <id|dir>\` (static check + real client compile) / \`helmx plugins reload <id>\` (hot reload after doctor check) / \`helmx plugins rescan\`
  - \`helmx plugins init [name] [--dir <parent-dir>] [--template minimal|full|app] [--force]\` / \`helmx plugins types [dir] [--dir <dir>]\` / \`helmx plugins build [dir] [--out <dir> | --bundle <outDir>]\` (check \`<available_skills>\` for plugin authoring & build/verification guidance)
  - \`helmx plugins install <source> [--enable]\` (\`npm:<spec>\`, \`git:<repo>@<ref>\`, HTTPS Git, or Hub-local path; trusted in-process code, no sandbox) / \`helmx plugins update [<id>] [--all] [--source <source>]\` / \`helmx plugins remove <id> [--yes]\`
  - \`helmx plugins doc <id> <name> [--conversation <n> | --current] [--watch]\`
- Pass a nested JSON object to \`helmx plugins config <id> --input\`. Use \`null\` to reset a leaf and send the complete replacement when changing an array or dictionary. \`--set\` and \`--unset\` target top-level keys.
- **Action discovery & dynamic CLI mapping**: enabled non-tool public actions with \`exposeToPrompt !== false\` appear in \`<available_actions>\`; directly exposed actions appear in model tools; \`exposeToPrompt: false\` actions are documented in skills and discoverable live via \`run_action({ discover: true, pluginId?: "<pluginId>", query?: "<keyword>" })\` and \`run_action({ actionId, describe: true })\` (or \`helmx actions list --json\` in terminals). Plugin actions map to \`helmx <plugin> <action>\` in terminals (strips \`builtin:\`; override via \`cli.command\`).

### Approvals, artifacts, and escape hatch
- **In-session \`run_action\` (\`core:asks.*\`, \`core:conversations.artifacts_list\`)**: \`core:asks.list\` (query asks), \`core:asks.answer\` (answer another conversation's pending AskDoc with optional CAS \`expectedStateSeq\`; self-approval is rejected with \`409 self_mutation_forbidden\`), and \`core:asks.cancel\`. Use \`core:conversations.artifacts_list\` to list artifact metadata.
- **Terminal CLI reference**: \`helmx asks list [--conversation <id> | --current] [--status pending|answered|cancelled|superseded]\`, \`helmx asks answer <id> --answers <json> [--expected-state-seq <n>]\`, \`helmx asks cancel <id>\`; \`helmx artifacts list [id] [--current]\`, \`helmx artifacts put <filePath> [id] [--name <n>] [--mime-type <m>]\` (CLI-only byte upload), \`helmx artifacts get <id> [--output <path>]\` (CLI-only byte download / stdout pipe); \`helmx api <METHOD> <path> [--input <json>] [--field k=v]\` (CLI-only raw HTTP).
- **In-session artifact delivery & inspection**: use \`read_artifact\` to paginate or search text artifacts (never look up \`metadata.path\` on local disk), or \`helmx artifacts get <id> [--output <path>]\` in \`bash\` for script/binary processing. Use \`write/edit(..., artifact: true)\` for generated text, or \`register_artifact({ path })\` (max 15 MiB; resolves relative to conversation cwd on bound node, or pass exact absolute path e.g. \`$PWD/report-<id>.png\` after verifying it exists). Registration copies the file independently (do before cleaning worktrees), and you link it as \`[filename](artifact:<id>)\` or \`![image](artifact:<id>)\`. CLI \`put\`/\`get\` operate on the calling machine's cwd.
- **In-chat navigable deep links (\`target\`)**: whenever any \`run_action\` or tool response returns a declarative \`target\` field (such as \`screen:<pluginId>/<screenId>?...\`, \`conversation:<id>\`, or \`agent:<profileId>\`), link to it verbatim in Markdown as \`[label](<target>)\` so users can open it directly across workspaces and remote nodes — never guess paths or hand-encode URLs.

## Topic manuals on demand

Read the reference file before acting:
- Before authoring a custom skill (\`~/.helmx/skills/<id>/SKILL.md\` or workspace \`.helmx/skills/<id>/SKILL.md\`):
  \`load_skill({ skillId: "helmx-cli", path: "references/skill-authoring.md" })\`.
- Plugin/micro-app development, UI HIG, interactive displays, and other extension capabilities: choose per the current turn's available skill descriptions -- load the applicable skill first, then follow its guidance; with no applicable skill, use plain Markdown and never reference manuals outside the catalog.
`

const SKILL_AUTHORING_TEMPLATE = `# Custom Skill Authoring Reference

Skills are operation manuals the model loads on demand; keep \`SKILL.md\` short and put details in \`references/\`.

## Storage locations & priority

Same-name resolution follows:
\`Hub <dataDir>/skills/<id>/\` > \`Hub ~/.agents/skills/<id>/\` > \`node ~/.helmx/skills/<id>/\` > \`node ~/.agents/skills/<id>/\` > \`workspace .helmx/skills/<id>/\`.

- Hub global custom skills live under \`~/.helmx/skills/<id>/\` (or \`$HELMX_DATA_DIR/skills/<id>/\` when \`HELMX_DATA_DIR\` is configured). Bash running on a remote node must not treat the local \`~/.helmx\` as the Hub's asset directory.
- Project-scoped workspace skills live under \`<cwd>/.helmx/skills/<id>/\` on the conversation's node.
- System-managed skills (\`managedByPlugin: core:*\` or \`builtin:*\`) are overwritten on boot and cannot be mutated via skill write APIs; create custom skills to extend.

## Bundle layout & SKILL.md skeleton

\`\`\`
~/.helmx/skills/deploy-playbook/
  SKILL.md              # required: frontmatter + index-level body
  references/
    rollback.md         # on-demand drill-down files (nested subdirs allowed)
    db-migrate.md
  workflows/            # optional: companion JS workflows executed via workflow plugin
    review.js
\`\`\`

\`SKILL.md\` skeleton:

\`\`\`markdown
---
name: deploy-playbook
description: Release process playbook (the model decides when to load by this sentence)
---

# Release Process

Read the reference files first when a scenario matches:

- references/rollback.md: rollback steps
- references/db-migrate.md: database migration
\`\`\`

## Companion workflows inside a skill bundle

- Skills can ship deterministic JS workflow modules under \`workflows/<name>.js\` alongside \`SKILL.md\` and \`references/\`.
- \`core:skills.save\` \`references\` accepts any safe relative path inside the skill bundle (for example \`"workflows/review.js"\`), so a skill and its companion workflow can be authored and distributed together atomically.
- Reference a skill-bundled workflow directly from \`SubagentWorkflow({ skill: { skillId: "<id>", path: "workflows/review.js" } })\` or register a reusable workflow entry via \`builtin:workflow.save({ skill: { skillId: "<id>", path: "workflows/review.js" } })\`.

## Key rules & verification

- The \`id\` directory name must match \`[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\`.
- Sub-file paths (e.g. inside \`references/\` or \`workflows/\`) forbid absolute paths, \`..\`, backslashes, and symlinks (strictly validated; max 256 KiB per file).
- Custom skills must NOT declare \`managedByPlugin\` in frontmatter.
- Prefer \`run_action\` with \`core:skills.save\` (\`{ id, skillMd, references? }\`) and \`core:skills.delete\` (\`{ id }\`) to create/update/remove Hub global custom skills atomically (equivalent terminal CLI: \`helmx skills save <id> ...\` and \`helmx skills delete <id>\`).
- The \`description\` decides triggering — write it concretely and scenario-specific; keep details out of \`SKILL.md\` and let the index point to \`references/*.md\`.
- After writing, verify recognition with \`helmx skills list [--current]\` and readability with \`helmx skills read <id> [--current]\`.
- Human inputs starting with one or more leading \`/skill:<id>\` tokens (e.g. \`/skill:a /skill:b <message>\`, at most 5) automatically inline each \`SKILL.md\` (and its \`<skill_files>\` reference index) in order into the first turn's model context without needing a separate \`load_skill\` call; nested \`references/*\` files are still loaded on demand via \`load_skill({ skillId, path })\`.
`

const helmxCliSkillVars: Record<string, string> = {
  SKILL_ID: HELMX_CLI_SKILL_ID,
  MANAGED_BY: HELMX_CLI_SKILL_OWNER,
}

export const HELMX_CLI_SKILL_MD: string = renderSkillTemplate(
  HELMX_CLI_SKILL_TEMPLATE,
  helmxCliSkillVars,
)

export const HELMX_CLI_SKILL_AUTHORING_MD: string = renderSkillTemplate(
  SKILL_AUTHORING_TEMPLATE,
  helmxCliSkillVars,
)

export const HELMX_CLI_SKILL_ASSET: SkillBundleAsset = {
  id: HELMX_CLI_SKILL_ID,
  skillMd: HELMX_CLI_SKILL_MD,
  references: {
    'skill-authoring.md': HELMX_CLI_SKILL_AUTHORING_MD,
  },
}
