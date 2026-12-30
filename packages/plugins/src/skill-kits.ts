/**
 * `builtin:skill-kits`: companion Skill Kit (`helmx/kit.json`) policy — baseline reconciliation,
 * `kits-state.json` ledger, and sanitized three-mode export with two-tier secret gate.
 */
import { SKILL_BADGE_SLOT, SKILL_CATALOG_SLOT, SKILL_DETAIL_SECTION_SLOT, s, type PluginDefinition, type SkillScopeTarget } from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import {
  SKILL_KITS_PLUGIN_ID, SKILL_KITS_SKILL_ID, exportInput, recordInput, statusInput, statusOutput,
  type SkillKitExportInput, type SkillKitExportResult, type SkillKitRecordInput, type SkillKitRecordResult,
  type SkillKitsStatusResponse,
} from './skill-kits/contract.js'
import { registerCompanionSkill } from './companion-skill.js'
import { KitSyncEngine } from './skill-kits/engine.js'
import { catalogRead, kitExport, kitManage } from './skill-kits/access.js'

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
    ...resolvePluginClientAssets(SKILL_KITS_PLUGIN_ID, 'skill-kits', 'skill_kits_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.ui.slot({ id: 'status', target: SKILL_CATALOG_SLOT, client: { module: 'client.tsx', export: 'SkillKitsCatalog' } })
      ctx.ui.slot({ id: 'badge', target: SKILL_BADGE_SLOT, client: { module: 'client.tsx', export: 'SkillKitBadge' } })
      ctx.ui.slot({ id: 'details', target: SKILL_DETAIL_SECTION_SLOT, client: { module: 'client.tsx', export: 'SkillKitDetails' } })

      const engine = new KitSyncEngine(ctx.host)
      const delegated = <T>(run: () => Promise<T>) => ctx.host.withDelegation(ctx.host.captureDelegation(), run)
      registerCompanionSkill(ctx, SKILL_KITS_SKILL_ID)

      ctx.action<SkillScopeTarget, SkillKitsStatusResponse>({
        resource: catalogRead, id: 'status', idempotent: true, readOnly: true, exposeToPrompt: false,
        description: 'Scan visible skills for helmx/kit.json and return baseline diffs, plugin status, and three-way conflicts. Select conversationId or nodeId with optional cwd, or omit both for Hub skills.',
        inputSchema: statusInput,
        outputSchema: statusOutput,
        cli: { currentConversation: true, summaryFields: [
          'kits.skillId', 'kits.source', 'kits.version', 'kits.status', 'kits.errorCode',
          'kits.profiles.id', 'kits.profiles.status', 'kits.templates.id', 'kits.templates.status',
          'kits.plugins.id', 'kits.plugins.status', 'kits.plugins.contentChanged',
        ] },
        handler: (input, caller) => delegated(() => engine.listStatus(input, caller.conversationId)),
      })
      ctx.action<SkillKitRecordInput, SkillKitRecordResult>({
        resource: kitManage, id: 'record', exposeToPrompt: false,
        description: 'Verify local assets and record synchronized upstream baselines in kits-state.json. Pass remove: true to untrack a kit.',
        inputSchema: recordInput,
        outputSchema: s.object({ ok: s.literal(true), skillId: s.string(), removed: s.optional(s.literal(true)), state: s.optional(s.anyObject()) }),
        cli: { positional: [{ field: 'id', required: true }], currentConversation: true, summaryFields: ['ok', 'skillId', 'removed'] },
        handler: (input, caller) => delegated(() => engine.recordKit(input, caller.conversationId)),
      })
      ctx.action<SkillKitExportInput, SkillKitExportResult>({
        resource: kitExport, id: 'export', idempotent: true, exposeToPrompt: false,
        description: 'Sanitize local profiles, global templates, and plugins (bundle/source/reference) with two-tier secret scanning and return UTF-8 skill kit files.',
        inputSchema: exportInput,
        cli: { summaryFields: ['totalBytes', 'warnings'] },
        outputSchema: s.object({ files: s.record(s.string()), totalBytes: s.integer({ minimum: 0 }), warnings: s.array(s.string()) }),
        handler: (input, caller) => delegated(() => engine.exportKit(input, caller.conversationId)),
      })
    },
  }
}
