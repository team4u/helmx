/**
 * `builtin:skill-kits`: companion Skill Kit (`helmx/kit.json`) policy — baseline reconciliation,
 * `kits-state.json` ledger, and sanitized three-mode export with two-tier secret gate.
 */
import { s, type PluginDefinition, type SkillScopeTarget } from '@helmx/protocol'
import {
  SKILL_KITS_PLUGIN_ID, SKILL_KITS_SKILL_ID, exportInput, recordInput, statusInput,
  type SkillKitExportInput, type SkillKitExportResult, type SkillKitRecordInput, type SkillKitRecordResult,
  type SkillKitsStatusResponse,
} from './skill-kits/contract.js'
import { registerCompanionSkill } from './companion-skill.js'
import { KitSyncEngine } from './skill-kits/engine.js'

export { SKILL_KITS_PLUGIN_ID, SKILL_KITS_SKILL_ID }
export { KitSyncEngine, KIT_FILE_MAX_BYTES, type KitSyncEngineDeps } from './skill-kits/engine.js'

export type * from './skill-kits/contract.js'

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
      const engine = new KitSyncEngine(ctx.host)
      registerCompanionSkill(ctx, SKILL_KITS_SKILL_ID)

      ctx.action<SkillScopeTarget, SkillKitsStatusResponse>({
        id: 'status', idempotent: true, readOnly: true, exposeToPrompt: false,
        description: 'Scan visible skills for helmx/kit.json and return baseline diffs, plugin status, and three-way conflicts. Select conversationId or nodeId with optional cwd, or omit both for Hub skills.',
        inputSchema: statusInput,
        outputSchema: s.object({ kits: s.array(s.anyObject()) }),
        cli: { currentConversation: true },
        handler: (input, caller) => engine.listStatus(input, caller.conversationId),
      })
      ctx.action<SkillKitRecordInput, SkillKitRecordResult>({
        id: 'record', exposeToPrompt: false,
        description: 'Verify local assets and record synchronized upstream baselines in kits-state.json. Pass remove: true to untrack a kit.',
        inputSchema: recordInput,
        outputSchema: s.object({ ok: s.literal(true), skillId: s.string(), removed: s.optional(s.literal(true)), state: s.optional(s.anyObject()) }),
        cli: { positional: [{ field: 'id', required: true }], currentConversation: true },
        handler: (input, caller) => engine.recordKit(input, caller.conversationId),
      })
      ctx.action<SkillKitExportInput, SkillKitExportResult>({
        id: 'export', idempotent: true, exposeToPrompt: false,
        description: 'Sanitize local profiles, global templates, and plugins (bundle/source/reference) with two-tier secret scanning and return UTF-8 skill kit files.',
        inputSchema: exportInput,
        outputSchema: s.object({ files: s.record(s.string()), totalBytes: s.integer({ minimum: 0 }), warnings: s.array(s.string()) }),
        handler: input => engine.exportKit(input),
      })
    },
  }
}
