/**
 * `builtin:skill-kits`: companion Skill Kit (`helmx/kit.json`) policy — baseline reconciliation,
 * `kits-state.json` ledger, and sanitized three-mode export with two-tier secret gate.
 */
import type { JsonSchema, KitSyncScope, PluginDefinition } from '@helmx/protocol'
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

interface DelegatedOp {
  delegate: { actionId: string }
  description: string
  action: { idempotent?: boolean }
  inputSchema: JsonSchema
  outputSchema: JsonSchema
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
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: SKILL_KITS_PLUGIN_ID,
              skillId: SKILL_KITS_SKILL_ID,
              relativeDir: 'skill-kits/skill',
              missingErrorCode: 'skill_kits_skill_missing',
            }),
          )
        },
        stop() {},
      })

      // Internal actions back protocol `core:skills.kits_*` delegates so lifecycle gating removes all surfaces on disable.
      const bind = <I, O>(op: DelegatedOp, handler: (input: I, conversationId?: number) => Promise<O>): void => {
        ctx.action<I, O>({
          id: op.delegate.actionId,
          description: op.description,
          visibility: 'internal',
          ...(op.action.idempotent === true ? { idempotent: true } : {}),
          inputSchema: op.inputSchema,
          outputSchema: op.outputSchema,
          handler: (input, context) => handler(input, context.conversationId),
        })
      }

      bind<KitSyncScope, SkillKitsStatusResponse>(SKILL_KITS_STATUS_OPERATION, (i, conversationId) => engine.listStatus(i, conversationId))
      bind<SkillKitRecordInput, SkillKitRecordResult>(SKILL_KITS_RECORD_OPERATION, (i, conversationId) => engine.recordKit(i, conversationId))
      bind<SkillKitExportInput, SkillKitExportResult>(SKILL_KITS_EXPORT_OPERATION, (i) => engine.exportKit(i))
    },
  }
}
