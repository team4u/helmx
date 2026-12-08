/** Pure state parsing, card synthesis, filtering, validation, and starter preset builders for builtin:tiers client. */
import type { HelmxLocale, HostModelEntry, ModelTierSpec } from '@helmx/protocol/browser'

export const TIERS_PLUGIN_ID = 'builtin:tiers' as const
export const TIERS_STATE_DOC = 'state' as const
export const TIERS_SCREEN_ID = 'main' as const
const TIER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/
const TIER_TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/

export type TiersManagerTab = 'tiers' | 'templates'
export type TierAvailabilityStatus = 'available' | 'disabled' | 'unavailable'

export interface TierTemplateView {
  id: string
  name: string
  description?: string
  tiers: Record<string, ModelTierSpec>
  updatedAt: number
}

export interface TierItemView {
  id: string
  spec: ModelTierSpec
  status: TierAvailabilityStatus
}

export interface StarterTierPreset {
  id: string
  suggestedThinkingLevel: string
  description: string
}

export interface TierFormDraft {
  id: string
  model: string
  thinkingLevel: string
  suggestedThinkingLevel: string
  description: string
}

export interface SetTierActionInput {
  id: string
  model: string
  thinkingLevel?: string
  description?: string
}

export interface ParsedTiersDoc {
  tiers: Record<string, ModelTierSpec>
  templates: TierTemplateView[]
  activeTemplate?: string
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

export function parseTiersStateDoc(raw: unknown): ParsedTiersDoc {
  if (!isRecord(raw)) return { tiers: {}, templates: [] }
  const tiers: Record<string, ModelTierSpec> = {}
  if (isRecord(raw.tiers)) {
    for (const [id, rawSpec] of Object.entries(raw.tiers)) {
      if (!isRecord(rawSpec) || typeof rawSpec.model !== 'string') continue
      const thinkingLevel = nonEmpty(rawSpec.thinkingLevel)
      const description = nonEmpty(rawSpec.description)
      tiers[id] = { model: rawSpec.model, ...(thinkingLevel ? { thinkingLevel } : {}), ...(description ? { description } : {}) }
    }
  }
  const templates: TierTemplateView[] = []
  if (isRecord(raw.templates)) {
    for (const rawTpl of Object.values(raw.templates)) {
      if (!isRecord(rawTpl) || typeof rawTpl.id !== 'string' || typeof rawTpl.name !== 'string') continue
      const description = nonEmpty(rawTpl.description)
      templates.push({
        id: rawTpl.id,
        name: rawTpl.name,
        ...(description ? { description } : {}),
        tiers: isRecord(rawTpl.tiers) ? (rawTpl.tiers as Record<string, ModelTierSpec>) : {},
        updatedAt: typeof rawTpl.updatedAt === 'number' && Number.isFinite(rawTpl.updatedAt) ? rawTpl.updatedAt : 0,
      })
    }
  }
  templates.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  const activeTemplate = nonEmpty(raw.activeTemplate)
  return { tiers, templates, ...(activeTemplate ? { activeTemplate } : {}) }
}

const STARTER_TIERS: ReadonlyArray<readonly [string, string, string, string]> = [
  ['scout', '', '检索、日志扫描、文档摘要和轻量整理；吞吐高、单位调用成本低', 'Efficient for search, log scanning, document summaries, and lightweight synthesis; fast and low-cost per call'],
  ['coder', 'high', '适合方案明确的功能开发、模块改写、测试编写与常规排错；能力与成本较均衡', 'Balanced capability and cost for well-scoped implementation, refactoring, test writing, and routine debugging'],
  ['senior', 'xhigh', '适合跨模块实现、高难度重构和复杂故障定位；推理能力更强、成本更高', 'Stronger reasoning for cross-module implementation, difficult refactoring, and complex debugging at higher cost'],
  ['architect', 'high', '适合复杂架构分析、关键契约权衡和困难根因诊断；高推理能力、调用成本高', 'High-reasoning capability for complex architecture, critical contract trade-offs, and difficult root-cause analysis; high cost per call'],
  ['reviewer', 'xhigh', '适合高标准代码审查、并发与边界问题分析、变更验收；审查能力强、调用成本高', 'High-bar code review, concurrency and edge-case analysis, and change verification at higher cost per call']
]

export const getStarterTierPresets = (locale: HelmxLocale): StarterTierPreset[] =>
  STARTER_TIERS.map(([id, suggestedThinkingLevel, zhDesc, enDesc]) => ({
    id,
    suggestedThinkingLevel,
    description: locale === 'zh-CN' ? zhDesc : enDesc,
  }))

export const createEmptyTierDraft = (preset?: StarterTierPreset): TierFormDraft => ({
  id: preset?.id ?? '',
  model: '',
  thinkingLevel: '',
  suggestedThinkingLevel: preset?.suggestedThinkingLevel ?? '',
  description: preset?.description ?? '',
})

export const tierSpecToDraft = (id: string, spec: ModelTierSpec): TierFormDraft => ({
  id,
  model: spec.model,
  thinkingLevel: spec.thinkingLevel ?? '',
  suggestedThinkingLevel: '',
  description: spec.description ?? '',
})

export const isTierDraftDirty = (
  draft: TierFormDraft,
  savedId: string | undefined,
  savedSpec: ModelTierSpec | undefined,
): boolean =>
  savedId === undefined ||
  savedSpec === undefined ||
  draft.id.trim() !== savedId ||
  draft.model.trim() !== savedSpec.model ||
  draft.thinkingLevel.trim() !== (savedSpec.thinkingLevel ?? '') ||
  draft.description.trim() !== (savedSpec.description ?? '')

export type TierDraftValidationError = 'id_required' | 'duplicate_id' | 'model_required'

export function validateTierDraft(
  draft: TierFormDraft,
  options: { mode: 'create' | 'edit'; existingIds: ReadonlySet<string> },
): { ok: true; payload: SetTierActionInput } | { ok: false; code: TierDraftValidationError } {
  const id = draft.id.trim()
  if (!TIER_ID_PATTERN.test(id)) return { ok: false, code: 'id_required' }
  if (options.mode === 'create' && options.existingIds.has(id)) return { ok: false, code: 'duplicate_id' }
  const model = draft.model.trim()
  if (!model.includes('/')) return { ok: false, code: 'model_required' }
  const thinkingLevel = draft.thinkingLevel.trim()
  const description = draft.description.trim()
  return {
    ok: true,
    payload: { id, model, ...(thinkingLevel ? { thinkingLevel } : {}), ...(description ? { description } : {}) },
  }
}

export function validateTemplateForm(input: {
  id: string
  name: string
  description: string
}): { ok: true; payload: { id: string; name: string; description?: string } } | { ok: false; code: 'template_fields_required' | 'template_id_invalid' } {
  const id = input.id.trim()
  const name = input.name.trim()
  const description = input.description.trim()
  if (!id || !name) return { ok: false, code: 'template_fields_required' }
  if (!TIER_TEMPLATE_ID_PATTERN.test(id)) return { ok: false, code: 'template_id_invalid' }
  return { ok: true, payload: { id, name, ...(description ? { description } : {}) } }
}

export function resolveTierRowStatus(modelRef: string, models: ReadonlyArray<HostModelEntry>): 'draft' | TierAvailabilityStatus {
  const trimmed = modelRef.trim()
  if (!trimmed) return 'draft'
  const entry = models.find((m) => m.id === trimmed)
  if (!entry) return 'unavailable'
  if (entry.disabled === true) return 'disabled'
  return entry.available ? 'available' : 'unavailable'
}

export const synthesizeTierItems = (tiers: Readonly<Record<string, ModelTierSpec>>, models: ReadonlyArray<HostModelEntry>): TierItemView[] =>
  Object.entries(tiers).map(([id, spec]) => {
    const rawStatus = resolveTierRowStatus(spec.model, models)
    return { id, spec, status: rawStatus === 'draft' ? 'unavailable' : rawStatus }
  })

export function filterTierItems(items: ReadonlyArray<TierItemView>, opts: { query: string }): TierItemView[] {
  const q = opts.query.trim().toLowerCase()
  if (q === '') return [...items]
  return items.filter(
    (item) =>
      `tier/${item.id}`.toLowerCase().includes(q) ||
      item.spec.model.toLowerCase().includes(q) ||
      (item.spec.description?.toLowerCase().includes(q) ?? false),
  )
}
