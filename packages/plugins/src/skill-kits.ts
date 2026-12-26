/**
 * `builtin:skill-kits`: companion Skill Kit (`helmx/kit.json`) policy — baseline reconciliation,
 * `kits-state.json` ledger, and sanitized three-mode export with two-tier secret gate.
 */
import {
  SKILL_BADGE_SLOT, SKILL_CATALOG_SLOT, SKILL_DETAIL_SECTION_SLOT,
  SKILL_KITS_EXPORT_OPERATION,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_RECORD_OPERATION,
  SKILL_KITS_SKILL_ID,
  SKILL_KITS_STATUS_OPERATION,
  type CoreDelegatedOperations,
  type PluginDefinition,
  type SKILL_CORE_OPERATIONS,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { registerCompanionSkill } from './companion-skill.js'
import { KitSyncEngine } from './skill-kits/engine.js'

export { SKILL_KITS_PLUGIN_ID, SKILL_KITS_SKILL_ID }
export { KitSyncEngine, KIT_FILE_MAX_BYTES, type KitSyncEngineDeps } from './skill-kits/engine.js'

type DelegatedOp = CoreDelegatedOperations<typeof SKILL_CORE_OPERATIONS>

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
      registerCompanionSkill(ctx, SKILL_KITS_SKILL_ID)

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

      bind(SKILL_KITS_STATUS_OPERATION, engine.listStatus.bind(engine))
      bind(SKILL_KITS_RECORD_OPERATION, engine.recordKit.bind(engine))
      bind(SKILL_KITS_EXPORT_OPERATION, engine.exportKit.bind(engine))
    },
  }
}
