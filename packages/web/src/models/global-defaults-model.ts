import { isRecord, type ConversationModelOverrideCounts, type HostModelsSlice, type ModelDisplayResolver, type Profile } from '@helmx/protocol/browser'
import type { OverrideChainLayer } from '../centers/CenterPrimitives.js'
import { resolveTierModelTarget } from '../centers/center-utils.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { resolveEffectiveProfileModel } from '../profiles/profile-center-model.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'

export interface ModelThinkingRow { model: string; level: string }
export interface DefaultsEdits {
  conversation?: ModelThinkingRow
  compaction?: ModelThinkingRow
  rows?: Array<ModelThinkingRow & { key: number }>
  rowsBase?: string
}

export function parseDefaultsEdits(value: unknown): DefaultsEdits | undefined {
  const isChoice = (v: unknown): v is ModelThinkingRow => isRecord(v) && typeof v.model === 'string' && typeof v.level === 'string'
  if (!isRecord(value)) return
  const { conversation, compaction, rows, rowsBase } = value
  if (rowsBase !== undefined && typeof rowsBase !== 'string') return
  if (conversation !== undefined && !isChoice(conversation)) return
  if (compaction !== undefined && !isChoice(compaction)) return
  if (rows !== undefined) {
    if (!Array.isArray(rows)) return
    let previous = -1
    for (const row of rows) {
      if (!isChoice(row) || (rowsBase === undefined && row.model !== '')) return
      if (!('key' in row) || typeof row.key !== 'number' || !Number.isSafeInteger(row.key) || row.key <= previous) return
      previous = row.key
    }
  }
  return { conversation, compaction, rows, rowsBase }
}

export type ModelThinkingRowIssue = { kind: 'missingLevel'; model: string } | { kind: 'duplicate'; model: string }
export type GlobalDefaultsSettingSectionId = 'override' | 'defaultModel' | 'compaction' | 'perModel'
export interface GlobalDefaultsOverrideOverview {
  layers: OverrideChainLayer[]; effectiveModelLabel: string; effectiveSourceLabel: string
  profileOverrideCount: number; profileInheritCount: number; sessionOverrideCount?: number; tempOverrideCount?: number
}

export const rowsFromModelThinkingLevels = (map: Record<string, string> | undefined): ModelThinkingRow[] =>
  map === undefined ? [] : Object.keys(map).sort().map((model) => ({ model, level: map[model] ?? '' }))

export function reviewModelThinkingRows(rows: ReadonlyArray<ModelThinkingRow>): ModelThinkingRowIssue | null {
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row.model) continue
    if (!row.level) return { kind: 'missingLevel', model: row.model }
    if (seen.has(row.model)) return { kind: 'duplicate', model: row.model }
    seen.add(row.model)
  }
  return null
}

export function findInvalidModelThinkingRowIndices(rows: ReadonlyArray<ModelThinkingRow>): Set<number> {
  const invalid = new Set<number>()
  const firstIdx = new Map<string, number>()
  rows.forEach((row, i) => {
    if (!row.model) return
    if (!row.level) invalid.add(i)
    const first = firstIdx.get(row.model)
    if (first !== undefined) { invalid.add(first); invalid.add(i) }
    else firstIdx.set(row.model, i)
  })
  return invalid
}

export function modelThinkingLevelsFromRows(rows: ReadonlyArray<ModelThinkingRow>): Record<string, string> {
  const levels: Record<string, string> = {}
  for (const row of rows) if (row.model) levels[row.model] = row.level
  return levels
}

export function matchGlobalDefaultsSections(query: string, t: WebMessageTranslator): Record<GlobalDefaultsSettingSectionId, boolean> {
  const needle = query.trim()
  if (!needle) return { override: true, defaultModel: true, compaction: true, perModel: true }
  const m = (fields: ReadonlyArray<string>) => matchesNormalizedQuery(needle, fields)
  return {
    override: m([t('models.defaults.overrideTitle'), t('models.defaults.inheritanceChain'), 'global', 'profile', 'session', 'temporary', 'override', '覆盖', '继承', '全局', '角色', '会话', '临时']),
    defaultModel: m([t('models.defaults.section'), t('models.defaults.modelLabel'), t('models.defaults.modelHint'), 'defaultModel', 'thinking', '默认模型']),
    compaction: m([t('models.defaults.compactionLabel'), t('models.defaults.compactionHint'), t('models.defaults.section'), 'advanced', 'compaction', '压缩', '高级']),
    perModel: m([t('models.defaults.perModelTitle'), t('models.defaults.perModelHelp'), 'advanced', 'thinking', 'per-model', '思考', '高级']),
  }
}

export function buildGlobalDefaultsOverrideOverview(
  input: {
    displayModel?: ModelDisplayResolver
    globalModel: string; globalThinkingLevel: string; profiles: ReadonlyArray<Profile>
    overrideCounts?: ConversationModelOverrideCounts; previewProfileId?: string
    catalog?: Pick<HostModelsSlice, 'models' | 'modelTiers' | 'modelThinkingLevels'>
  },
  t: WebMessageTranslator,
): GlobalDefaultsOverrideOverview {
  const globalTrimmed = input.globalModel.trim()
  const profileOverrideCount = input.profiles.filter((p) => (p.defaultModel ?? p.model ?? '').trim() !== '').length
  const profileInheritCount = input.profiles.length - profileOverrideCount
  const { sessionOverrideCount, tempOverrideCount } = input.overrideCounts ?? {}
  const countLabel = (count?: number) => count === undefined ? '—' : count > 0 ? t('models.defaults.activeCount', { count }) : t('models.override.none')

  const title = (ref: string) => input.displayModel?.(ref).title ?? ref
  const fmt = (modelRef: string | undefined, level: string | undefined): string => {
    if (!modelRef) return t('models.defaults.notSet')
    const tierTarget = resolveTierModelTarget(modelRef, input.catalog)
    const withLevel = `${title(modelRef)}${level ? ` (${level})` : ''}`
    return tierTarget ? `${withLevel} -> ${title(tierTarget)}` : withLevel
  }

  const previewProfile = input.previewProfileId ? input.profiles.find((p) => p.id === input.previewProfileId) : undefined
  const previewBound = previewProfile ? (previewProfile.defaultModel ?? previewProfile.model ?? '').trim() : ''
  const baseline = globalTrimmed || input.globalThinkingLevel ? { defaultModel: globalTrimmed, defaultThinkingLevel: input.globalThinkingLevel } : null
  const previewEffective = previewProfile ? resolveEffectiveProfileModel(previewProfile, baseline, input.catalog) : undefined
  const globalValueText = fmt(globalTrimmed || undefined, input.globalThinkingLevel || undefined)

  return {
    effectiveModelLabel: previewEffective ? fmt(previewEffective.model, previewEffective.thinkingLevel) : globalValueText,
    effectiveSourceLabel: previewProfile && previewEffective?.source === 'bound'
      ? t('models.defaults.sourceProfile', { name: previewProfile.name || previewProfile.id })
      : globalTrimmed ? t('models.defaults.sourceGlobal') : t('models.defaults.notSet'),
    profileOverrideCount, profileInheritCount, sessionOverrideCount, tempOverrideCount,
    layers: [
      { id: 'global', label: t('models.override.layerGlobal'), value: globalValueText, state: !globalTrimmed ? 'unset' : previewProfile && previewBound ? 'overridden' : 'active' },
      {
        id: 'profile', label: t('models.override.layerProfile'),
        value: previewProfile ? (previewBound ? fmt(previewEffective?.model, previewEffective?.thinkingLevel) : t('models.defaults.inheritGlobalTag')) : t('models.defaults.profileSummaryCount', { overridden: profileOverrideCount, total: input.profiles.length }),
        state: previewProfile ? (previewBound ? 'active' : 'unset') : profileOverrideCount > 0 ? 'summary' : 'unset',
      },
      { id: 'session', label: t('models.override.layerSession'), value: countLabel(sessionOverrideCount), state: sessionOverrideCount ? 'summary' : 'unset' },
      { id: 'temp', label: t('models.override.layerTemp'), value: countLabel(tempOverrideCount), state: tempOverrideCount ? 'summary' : 'unset' },
    ],
  }
}
