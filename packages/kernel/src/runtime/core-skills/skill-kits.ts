/**
 * Kernel-owned `skill-kits` managed skill (`managedByPlugin: core:skills`).
 *
 * Guides agents through deterministic companion Skill Kit (`helmx/kit.json`) synchronization,
 * three-way semantic conflict resolution, explicit plugin approval, and sanitized three-mode export.
 */
import type { BuiltinSkillAsset } from '../../services/skill-service.js'
import { renderSkillTemplate } from './template.js'

export const SKILL_KITS_SKILL_ID = 'skill-kits'
export const SKILL_KITS_SKILL_OWNER = 'core:skills'

const SKILL_KITS_SKILL_TEMPLATE = `---
name: {{SKILL_ID}}
description: "Use when installing, syncing, or updating companion skill kits (helmx/kit.json profiles, prompt templates, and plugins) via core:skills.kits_status and core:skills.kits_record, or exporting local profiles, templates, and plugins into a sanitized shareable Skill directory via core:skills.kits_export or helmx skills export-kit."
managedByPlugin: {{MANAGED_BY}}
---

# Companion Skill Kit Sync & Export SOP

Companion kits live inside any skill directory at \`helmx/kit.json\` and bundle portable Profiles (\`helmx/profiles/<id>/\`), global Prompt Templates (\`helmx/templates/templates.json\`), and external Plugin dependencies (remote \`source\` or embedded \`helmx/plugins/<id>/\`).

All \`core:skills.kits_*\` actions require a top-level \`ownedBy: "human"\` session (\`CORE_HOST_GOVERNANCE_SCOPE\`). Prefer \`run_action\` over \`bash\` whenever a \`core:*\` action exists; reserve \`bash\` for CLI-only operations (\`npx skills update\`, \`helmx plugins install/update\`, \`helmx skills export-kit <outDir>\`).

## 1. Install / Sync / Update Workflow

Follow this exact sequence when the user asks to sync or update a skill's companion kit (or invokes \`/skill:<id>\` to install/update dependencies):

1. **Refresh external skills (optional, local sessions only)**: if the user asked to pull upstream skill updates first, run \`npx skills update\` (or \`npx skills add <package>\`) via \`bash\`.
2. **Inspect deterministic kit diff**: call \`run_action({ actionId: "core:skills.kits_status", input: { nodeId?, cwd? } })\` (include \`nodeId\` and \`cwd\` when inspecting workspace \`.helmx/skills/\`).
   - If a kit reports \`status: "invalid_manifest"\`, report its \`error\` honestly and do not partially apply it.
3. **Handle plugin dependencies (security red line)**:
   - \`remote_plugin_path_unsupported\`: report honestly that embedded \`path\` plugins on remote nodes cannot be installed directly on the Hub host (advise syncing the skill on the Hub host or switching the manifest to a remote \`npm:\` / \`git:\` \`source\`).
   - \`missing\` or \`source_changed\`: **ALWAYS call \`ask_user\` before installing or switching plugin source**. Show the exact plugin ID, target \`source\` or \`resolvedPath\`, and an explicit warning that Helmx plugins run trusted in-process Node/UI code inside Hub without a sandbox. Only after explicit human approval, on a local Hub session:
     - For \`missing\`: run \`helmx plugins install <sourceOrResolvedPath> --enable\` via \`bash\`.
     - For \`source_changed\` (plugin already installed from a different source): run \`helmx plugins update <id> --source <sourceOrResolvedPath>\` via \`bash\` (avoids cross-source \`409\` rejection on \`install\` and preserves persisted \`ctx.doc\`).
   - \`installed\` (especially when \`contentChanged: true\`): run \`helmx plugins update <id>\` via \`bash\` (runs 4-stage \`doctor\` preflight and atomic hot reload).
4. **Reconcile Profiles and Global Prompt Templates (L1 / L1.5 / L2 / L3 protection)**:
   - \`owned_by_other_kit\`: **hard block** — report the conflicting \`ownerSkillId\` to the user; never overwrite another kit's assets.
   - \`deleted_locally\`: **skip by default** (respect user deletion so updates never resurrect removed assets; recreate only if the user explicitly asks).
   - \`unmanaged_collision\`: if \`managedByPlugin\` is set or the profile ID is \`assistant\`, **hard block**; otherwise call \`ask_user\` to confirm skipping vs adopting/merging.
   - \`uninstalled\`: create via \`core:profiles.create\` / \`core:templates.save\`. If \`missingTier\` is set, omit \`model\` so it follows the global default model instead of failing with \`409 model_disabled\`.
   - \`clean_update\`: silently fast-forward L1 portable fields via partial \`core:profiles.update\` / \`core:templates.save\`. Update L1.5 (\`model\`, \`thinkingLevel\`, \`modelScope\`) ONLY when \`modelPresetSyncable === true\` and \`missingTier\` is absent. **NEVER overwrite L2 local fields (\`nodeId\`, \`cwd\`, local concrete \`provider/model\`) or L3 \`MEMORY.md\`**.
   - \`conflict\`: inspect the returned \`{ base, local, upstream }\` triple, compose a three-way semantic merge preserving local user preferences alongside upstream improvements, and call \`ask_user\` (options: apply merged draft / keep local / adopt upstream) before writing.
   - \`up_to_date\` / \`local_ahead\`: no action needed.
5. **Advance baseline watermark**: call \`run_action({ actionId: "core:skills.kits_record", input: { id: "<skillId>", nodeId?, cwd? } })\` so \`<dataDir>/kits-state.json\` records the synchronized upstream snapshot (pass \`remove: true\` only when the user asks to untrack a kit).

## 2. Export / Share Workflow

Follow this sequence when the user asks to package local profiles, prompt templates, and/or external plugins into a shareable Skill directory:

1. **Inventory candidate assets**: inspect local assets via \`core:profiles.list\`, \`core:templates.list\`, and \`core:plugins.list\`. Note that \`export-kit\` automatically strips L2 host bindings (\`nodeId\`, \`cwd\`, concrete \`provider/model\` -> read-only \`modelHint\`) and never reads L3 \`MEMORY.md\`, while preserving \`tier/*\` semantic model presets.
2. **Confirm plugin export mode via \`ask_user\`**: for each external plugin included, present a default recommendation and ask the user to choose one mode:
   - \`bundle\`: self-contained dependency-free UTF-8 bundle (\`plugin.json\` + \`index.mjs\` + optional plain-text \`dist-client/\`, verified by 4-stage \`doctor\`) — recommended for local plugins with npm dependencies or zero-install sharing.
   - \`source\`: clean source tree excluding \`node_modules\`, \`.git\`, \`.helmx\`, \`dist\`, and \`dist-client\` — recommended for lightweight zero-dependency plugins meant to be inspected and modified directly.
   - \`reference\`: writes only \`{ id, source: "npm:..." | "git:..." }\` into \`helmx/kit.json\` — recommended for published or large plugins (fails with \`400 plugin_missing_remote_source\` if no remote source is available).
3. **Run sanitized export**:
   - In a local terminal/session writing to a target folder: run \`helmx skills export-kit <outDir> [--skill-id <id>] [--profile <id>...] [--template <id>...] [--plugin <id[:bundle|source|reference]>...] [--with-skills] [--json]\` (the Hub returns a pure UTF-8 file map <= 4 MiB and the CLI writes files atomically on the caller's machine).
   - Programmatically via action: call \`run_action({ actionId: "core:skills.kits_export", input })\` and write the returned \`files\` map into the target workspace.
4. **Respect the two-tier secret gate**:
   - \`422 kit_export_secret_detected\`: a live credential registered in \`SecretStash\` was matched. This red line **cannot be bypassed** — edit the asset to remove the secret and retry.
   - \`422 kit_export_secret_suspected\`: a heuristic secret pattern (e.g. PEM header, \`sk-\`, \`ghp_\`, \`xoxb-\`) matched at the reported file/line. Inspect with the user; only if verified as a harmless placeholder/example, retry with \`allowSuspectedSecrets: true\` (\`--allow-suspected-secrets\`).
5. **Polish \`SKILL.md\`**: refine the generated \`SKILL.md\` description and usage instructions so recipients and agents trigger and sync the kit cleanly.
`

const skillKitsVars: Record<string, string> = {
  SKILL_ID: SKILL_KITS_SKILL_ID,
  MANAGED_BY: SKILL_KITS_SKILL_OWNER,
}

export const SKILL_KITS_SKILL_MD: string = renderSkillTemplate(
  SKILL_KITS_SKILL_TEMPLATE,
  skillKitsVars,
)

export const SKILL_KITS_SKILL_ASSET: BuiltinSkillAsset = {
  id: SKILL_KITS_SKILL_ID,
  skillMd: SKILL_KITS_SKILL_MD,
  references: {},
}
