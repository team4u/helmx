/**
 * `builtin:skill-kits`: companion Skill Kit (`helmx/kit.json`) policy — baseline reconciliation of bundled
 * Profiles / global Prompt Templates / external Plugin dependencies, the `kits-state.json` ledger, and the
 * sanitized three-mode export (bundle / source / reference) with the two-tier secret gate.
 *
 * Mechanism vs policy: the kernel only exposes `ctx.host.kitSync` (paths, skill directories, catalogs,
 * plugin management / build ports, tiers, `SecretStash` probe, writability guard); every rule about kits
 * lives in `KitSyncEngine` here. The three `ctx.action`s carry CLI metadata so `helmx skill-kits status`,
 * `skill-kits record`, and `skill-kits export` are dynamic commands that disappear with the plugin (dynamic
 * commands may not nest under the core `skills` group), and the managed `skill-kits` SOP is bootstrapped
 * through `ctx.host.skills.ensureSkill` for the same reason.
 */
import type { PluginDefinition } from '@helmx/protocol'
import type {
  SkillKitExportInput,
  SkillKitExportResult,
  SkillKitRecordInput,
  SkillKitRecordResult,
  SkillKitsStatusResponse,
} from '@helmx/protocol'
import { loadManagedSkillAsset } from './asset-paths.js'
import { KitSyncEngine } from './skill-kits/engine.js'
import {
  SKILL_KITS_ACTION_EXPORT,
  SKILL_KITS_ACTION_RECORD,
  SKILL_KITS_ACTION_STATUS,
  SKILL_KITS_CLI_COMMANDS,
  SKILL_KITS_EXPORT_INPUT_SCHEMA,
  SKILL_KITS_EXPORT_OUTPUT_SCHEMA,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_RECORD_INPUT_SCHEMA,
  SKILL_KITS_RECORD_OUTPUT_SCHEMA,
  SKILL_KITS_SKILL_ID,
  SKILL_KITS_STATUS_INPUT_SCHEMA,
  SKILL_KITS_STATUS_OUTPUT_SCHEMA,
  type SkillKitsStatusInput,
} from './skill-kits/contracts.js'

export {
  SKILL_KITS_ACTION_EXPORT,
  SKILL_KITS_ACTION_RECORD,
  SKILL_KITS_ACTION_STATUS,
  SKILL_KITS_CLI_COMMANDS,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_SKILL_ID,
  type SkillKitsStatusInput,
}
export { KitSyncEngine, KIT_FILE_MAX_BYTES, type KitSyncEngineDeps } from './skill-kits/engine.js'

const SKILL_KITS_STATUS_DESCRIPTION =
  'Scan visible skills for helmx/kit.json companion kits and return baseline reconciliation diffs, plugin status, and 3-way conflict payloads'
const SKILL_KITS_RECORD_DESCRIPTION =
  'Verify on-disk assets and record synchronized upstream companion kit baselines into kits-state.json (or pass remove: true to untrack)'
const SKILL_KITS_EXPORT_DESCRIPTION =
  'Sanitize local profiles, global templates, and plugins (bundle/source/reference) with two-tier secret scanning and return UTF-8 skill kit files'

function readSkillKitsSkillAsset() {
  return loadManagedSkillAsset({
    pluginId: SKILL_KITS_PLUGIN_ID,
    skillId: SKILL_KITS_SKILL_ID,
    relativeDir: 'skill-kits/skill',
    missingErrorCode: 'skill_kits_skill_missing',
  })
}

export function createSkillKitsPlugin(): PluginDefinition {
  return {
    id: SKILL_KITS_PLUGIN_ID,
    name: { en: 'Skill Kits', 'zh-CN': '伴生技能套件' },
    description: {
      en: 'Companion skill kit (helmx/kit.json) sync, baseline tracking, and sanitized export of profiles, prompt templates, and plugins.',
      'zh-CN': '伴生技能套件（helmx/kit.json）同步、基线跟踪，以及角色、提示词模板与插件的脱敏导出。',
    },
    icon: 'boxes',
    version: '0.1.0',
    definePlugin(ctx) {
      const engine = new KitSyncEngine({
        kitSync: ctx.host.kitSync,
        profiles: ctx.host.profiles,
        skills: ctx.host.skills,
        listPlugins: () => ctx.host.listPlugins(),
        redact: (text) => ctx.host.redact(text),
        withFileLock: (path, fn) => ctx.host.withFileLock(path, fn),
        atomicWriteFile: (path, content) => ctx.host.atomicWriteFile(path, content),
      })

      ctx.service({
        id: 'skill-kits-skill',
        async start() {
          await ctx.host.skills.ensureSkill(readSkillKitsSkillAsset())
        },
        stop() {},
      })

      ctx.action<SkillKitsStatusInput, SkillKitsStatusResponse>({
        id: SKILL_KITS_ACTION_STATUS,
        description: SKILL_KITS_STATUS_DESCRIPTION,
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: SKILL_KITS_STATUS_INPUT_SCHEMA,
        outputSchema: SKILL_KITS_STATUS_OUTPUT_SCHEMA,
        cli: {
          command: [...SKILL_KITS_CLI_COMMANDS.status],
          description: `${SKILL_KITS_STATUS_DESCRIPTION} (--node <id> [--cwd <dir>] scopes to a node / workspace; --result-only prints the kit table)`,
          resultExtract: { path: ['kits'] },
        },
        handler: (input) => engine.listStatus(input),
      })

      ctx.action<SkillKitRecordInput, SkillKitRecordResult>({
        id: SKILL_KITS_ACTION_RECORD,
        description: SKILL_KITS_RECORD_DESCRIPTION,
        exposeToPrompt: false,
        inputSchema: SKILL_KITS_RECORD_INPUT_SCHEMA,
        outputSchema: SKILL_KITS_RECORD_OUTPUT_SCHEMA,
        cli: {
          command: [...SKILL_KITS_CLI_COMMANDS.record],
          description: `${SKILL_KITS_RECORD_DESCRIPTION} (--remove clears the kit; --profiles / --templates / --plugins record only the listed asset IDs)`,
          positional: [{ field: 'id', required: true }],
        },
        handler: (input) => engine.recordKit(input),
      })

      ctx.action<SkillKitExportInput, SkillKitExportResult>({
        id: SKILL_KITS_ACTION_EXPORT,
        description: SKILL_KITS_EXPORT_DESCRIPTION,
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: SKILL_KITS_EXPORT_INPUT_SCHEMA,
        outputSchema: SKILL_KITS_EXPORT_OUTPUT_SCHEMA,
        cli: {
          command: [...SKILL_KITS_CLI_COMMANDS.export],
          description: `${SKILL_KITS_EXPORT_DESCRIPTION}; the CLI writes the returned file map atomically into <outDir> on the caller's machine`,
          resultFiles: { field: 'files', outDirPositional: 'outDir', warningsField: 'warnings' },
        },
        handler: (input) => engine.exportKit(input),
      })
    },
  }
}
