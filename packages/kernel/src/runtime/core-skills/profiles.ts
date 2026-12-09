/**
 * Kernel-owned `profiles` managed skill (`managedByPlugin: core:profiles`).
 *
 * Lives under the `core:profiles` kernel domain so Profile (role)
 * CRUD, persona, and guardrail guidance stays aligned with core actions.
 */
import type { SkillBundleAsset } from '@helmx/protocol'
import { renderSkillTemplate } from './template.js'

export const PROFILES_SKILL_ID = 'profiles'
export const PROFILES_SKILL_OWNER = 'core:profiles'

const PROFILES_SKILL_TEMPLATE = `---
name: {{SKILL_ID}}
description: Use when inspecting, creating, configuring, or deleting Profiles (roles), SYSTEM.md personas, starter slot templates (role starters and global prompt templates), restrictToCwd guardrails, or skill allowlists via core:profiles.* and core:templates.* actions.
managedByPlugin: {{MANAGED_BY}}
---

# Profile (Role) Management

Use this skill whenever the user asks to inspect, create, update, or delete roles (Profiles), adjust a role's \`SYSTEM.md\` persona, model/thinking defaults, workspace restriction (\`restrictToCwd\`), skill allowlist, or starter prompts. For searching past conversations across roles or managing conversation lifecycle, load the \`conversations\` skill (\`core:conversations.*\`).

## Golden Rule: Prefer Structured \`run_action\` Over Shell CLI

Inside Agent turns, call structured internal actions via \`run_action\` instead of shelling out to \`helmx\` in \`bash\`:
- \`run_action\` enforces strict JSON Schema validation and returns structured JSON directly.
- Discover all reachable Profile actions live: \`run_action({ discover: true, pluginId: "core:profiles" })\` (or \`pluginId: "core:"\` / \`query\` keyword filtering).
- Inspect the exact \`inputSchema\` / \`outputSchema\` of any action without side effects: \`run_action({ actionId: "core:profiles.<id>", describe: true })\`.

## Profile Management Actions (\`core:profiles.*\`)

Manage roles (Profiles) via \`run_action({ actionId: "core:profiles.<id>", input })\`:

- **\`core:profiles.list\`**: \`{}\` — list all configured Profiles.
- **\`core:profiles.get\`**: \`{ id }\` — retrieve one Profile including its \`SYSTEM.md\` (\`system\`).
- **\`core:profiles.create\`**: \`{ id, name?, model?, thinkingLevel?, nodeId?, cwd?, restrictToCwd?, tags?, skills?, starters?, system? }\` — create a new Profile (\`managedByPlugin\` is rejected on create; \`restrictToCwd: true\` constrains file tools and subagent \`cwd\` to the conversation working directory as a model guardrail).
- **\`core:profiles.update\`**: \`{ id, name?, model?, thinkingLevel?, nodeId?, cwd?, restrictToCwd?, tags?, skills?, starters?, system? }\` — partial merge preserving untouched fields; \`managedByPlugin\` is immutable and cannot be modified or stripped.
- **\`core:profiles.delete\`**: \`{ id }\` — delete an unused, non-managed Profile (fails if still bound to any conversation, or if plugin-managed / default \`assistant\`).

## Global Prompt Template Actions (\`core:templates.*\`)

Manage cross-profile reusable prompt templates (\`<dataDir>/templates.json\`, max 50 items) via \`run_action({ actionId: "core:templates.<id>", input })\`:

- **\`core:templates.list\`**: \`{}\` — list all global reusable prompt templates (public idempotent read).
- **\`core:templates.save\`**: \`{ id, label, prompt, autoSend?, model?, thinkingLevel?, modelScope? }\` — create or replace a global template by slug ID (\`^[a-z0-9][a-z0-9_-]{0,63}$\`; \`autoSend: true\` submits immediately when the draft text is empty and the conversation is ready, and is rejected if \`prompt\` contains interactive template slots; \`modelScope\`: \`"nextTurn"\` [default] or \`"session"\`, requires \`model\` or \`thinkingLevel\`).
- **\`core:templates.delete\`**: \`{ id }\` — delete a global template by ID.

## Guardrails & Invariants (Enforced by the Kernel)

- **\`managedByPlugin\` Protection**: \`managedByPlugin\` is reserved for plugin bootstrap metadata — spoofing it on \`create\` is rejected, and \`update\` never modifies or removes an existing \`managedByPlugin\` marker.
- **\`restrictToCwd\` Workspace Guardrail**: Setting \`restrictToCwd: true\` restricts model-facing file tools (\`read\`/\`write\`/\`edit\`/\`register_artifact\`) and explicit subagent \`cwd\` to the conversation's working directory (\`path_outside_workspace\` on escape). It is a model-level guardrail, not an OS sandbox (\`bash\` still follows OS permissions).
- **\`skills\` Tri-State Allowlist**:
  - Omitted (\`undefined\`): all currently available skills are loadable.
  - Empty array (\`[]\`): disables all skills for this Profile.
  - Non-empty string array: only listed skill IDs are available (disabled plugins' managed skills remain unavailable regardless of allowlist).
- **Model Validation**: Explicit \`model\` overrides are validated against available enabled models; disabled models are rejected.
- **Deletion Protection**: Default \`assistant\`, plugin-managed Profiles, and Profiles still bound to any conversation cannot be deleted.
`

/**
 * Literal starter-slot syntax documentation appended after `renderSkillTemplate`.
 * Kept separate because this section intentionally documents user-facing `{{...}}`
 * interactive slot syntax that must remain verbatim in the emitted SKILL.md.
 */
const PROFILES_STARTER_SLOTS_SECTION = `
## Starter Prompt Templates (Interactive Slot Syntax)

Both Profile starters (\`starters: [{ label, prompt, pinToEmpty?, autoSend?, model?, thinkingLevel?, modelScope? }]\`, max 20 items; \`label\` <= 24 code points) and global templates (\`core:templates.*\`, max 50 items) appear in the standby and active-conversation \`+\` menu and \`/\` slash menu. Empty standby/timeline chip bars display at most the first 6 Profile starters with \`pinToEmpty !== false\`. Setting \`autoSend: true\` on a slotless template submits it immediately on trigger when the draft text is empty and the conversation is idle/ready (forbidden when \`prompt\` contains \`{{...}}\` slots). When a template declares optional \`model\` / \`thinkingLevel\`, \`modelScope\` defaults to \`"nextTurn"\` (pre-filling the Composer one-turn override, editable or clearable before send) or can be set to \`"session"\` to switch the conversation's model/thinking level persistently for subsequent turns.

Supported compact slot syntax:

- **\`{{name}}\`** — required text slot (blocks submit until filled).
- **\`{{name=default}}\`** — text slot pre-filled with \`default\` (editable or clearable; does not block submit).
- **\`{{name:opt1|opt2|opt3}}\`** — single-select enum slot (requires at least 2 distinct non-empty options; defaults to the first option).
- **\`{{name?}}\`** — optional text slot (outputs an empty string when left blank; never blocks submit).
- **\`{{name@directory}}\` / \`{{name@file}}\` / \`{{name@model}}\` / \`{{name@node}}\` / \`{{name@profile}}\`** — semantic schema controls (directory/file browser on the active node, model picker, node selector, or profile selector). Composes cleanly with \`?\` and \`=default\` (e.g. \`{{dir@directory?}}\`, \`{{reviewer@model=tier/reviewer}}\`); unknown \`@format\` suffixes remain literal plain text.

### Layout, Synchronization & Restraint Rules

- **Standalone multiline slots**: placing a plain text slot alone on its own line (surrounded only by optional spaces/tabs) automatically renders it as an auto-growing multi-line textarea — ideal for pasted source material such as \`{{原文内容}}\` or \`{{source_text}}\`.
- **Same-name synchronization**: repeating the same \`name\` inside one prompt shares a single value across every occurrence.
- **No false positives**: keep braces tight with no outer whitespace inside \`{{...}}\` (patterns like \`{{ .Values }}\`, \`\${{ secrets.TOKEN }}\`, and unknown \`{{foo@bar}}\` are intentionally treated as plain text).
- **Stay restrained**: limit each template to 1–4 high-value variables. Never embed an optional \`{{opt?}}\` inside half-open punctuation or parentheses (e.g. avoid \`（备注：{{note?}}）\`, which leaves dangling \`（备注：）\` when blank); prefer a default such as \`{{出处=无}}\` or place optional text on a clean standalone line.

### Examples

- Clipping & summarizing source text (default inline slot + standalone multiline slot):
  \`提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\\n{{原文内容}}\`
- Scoped review / digest (enum slot + default slot):
  \`扫描最近 {{范围:7天|14天|30天}} 的记录，围绕 {{关注方向=全部主题}} 给出整理建议。\`
- Cross-directory review with typed controls (directory picker + model picker):
  \`请检查目录 {{目录@directory}}，参考 {{评审模型@model=tier/reviewer}} 的标准输出评审结论。\`
`

const profilesSkillVars: Record<string, string> = {
  SKILL_ID: PROFILES_SKILL_ID,
  MANAGED_BY: PROFILES_SKILL_OWNER,
}

export const PROFILES_SKILL_MD: string =
  renderSkillTemplate(PROFILES_SKILL_TEMPLATE, profilesSkillVars) +
  PROFILES_STARTER_SLOTS_SECTION

export const PROFILES_SKILL_ASSET: SkillBundleAsset = {
  id: PROFILES_SKILL_ID,
  skillMd: PROFILES_SKILL_MD,
  references: {},
}
