/**
 * `builtin:skill-kits`: companion Skill Kit (`helmx/kit.json`) policy — baseline reconciliation of bundled
 * Profiles / global Prompt Templates / external Plugin dependencies, the `kits-state.json` ledger, and the
 * sanitized three-mode export (bundle / source / reference) with the two-tier secret gate.
 *
 * Mechanism vs policy: the kernel only exposes `ctx.host.kitSync` (paths, skill directories, catalogs,
 * plugin management / build ports, tiers, `SecretStash` probe, writability guard); every rule about kits
 * lives in `KitSyncEngine` here. The three `internal` actions are the sole implementation behind the original
 * `core:skills.kits_*` identities (HTTP `/api/skills/kits*`, `helmx skills kits*`, `run_action`, Workflow):
 * the kernel registers those identities with `delegate` and the action catalog gates them on this plugin's
 * lifecycle, so disabling the plugin removes every entry (`409 plugin_disabled` on invocation) while the
 * managed `skill-kits` SOP vanishes with it.
 */
import type { PluginDefinition, KitSyncScope } from '@helmx/protocol'
import {
  SKILL_KITS_EXPORT_OPERATION,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_RECORD_OPERATION,
  SKILL_KITS_SKILL_ID,
  SKILL_KITS_STATUS_OPERATION,
  type SkillKitExportInput,
  type SkillKitExportResult,
  type SkillKitRecordInput,
  type SkillKitRecordResult,
  type SkillKitsStatusResponse,
} from '@helmx/protocol'
import { loadManagedSkillAsset } from './asset-paths.js'
import { KitSyncEngine } from './skill-kits/engine.js'

export { SKILL_KITS_PLUGIN_ID, SKILL_KITS_SKILL_ID }
export { KitSyncEngine, KIT_FILE_MAX_BYTES, type KitSyncEngineDeps } from './skill-kits/engine.js'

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

      // The three actions are the single implementation of companion kit policy. They are `internal`: the
      // public identity stays the original `core:skills.kits_status | kits_record | kits_export` actions (same
      // schemas, declared in protocol `SKILL_CORE_OPERATIONS` with `delegate` pointing here), which the kernel
      // executes through these actions and gates on this plugin's lifecycle; no HTTP / run_action / Workflow /
      // CLI entry exposes the `builtin:` ids directly.
      ctx.action<KitSyncScope, SkillKitsStatusResponse>({
        id: SKILL_KITS_STATUS_OPERATION.delegate.actionId,
        description: SKILL_KITS_STATUS_OPERATION.description,
        visibility: 'internal',
        idempotent: SKILL_KITS_STATUS_OPERATION.action.idempotent,
        inputSchema: SKILL_KITS_STATUS_OPERATION.inputSchema,
        outputSchema: SKILL_KITS_STATUS_OPERATION.outputSchema,
        handler: (input) => engine.listStatus(input),
      })

      ctx.action<SkillKitRecordInput, SkillKitRecordResult>({
        id: SKILL_KITS_RECORD_OPERATION.delegate.actionId,
        description: SKILL_KITS_RECORD_OPERATION.description,
        visibility: 'internal',
        inputSchema: SKILL_KITS_RECORD_OPERATION.inputSchema,
        outputSchema: SKILL_KITS_RECORD_OPERATION.outputSchema,
        handler: (input) => engine.recordKit(input),
      })

      ctx.action<SkillKitExportInput, SkillKitExportResult>({
        id: SKILL_KITS_EXPORT_OPERATION.delegate.actionId,
        description: SKILL_KITS_EXPORT_OPERATION.description,
        visibility: 'internal',
        idempotent: SKILL_KITS_EXPORT_OPERATION.action.idempotent,
        inputSchema: SKILL_KITS_EXPORT_OPERATION.inputSchema,
        outputSchema: SKILL_KITS_EXPORT_OPERATION.outputSchema,
        handler: (input) => engine.exportKit(input),
      })
    },
  }
}
