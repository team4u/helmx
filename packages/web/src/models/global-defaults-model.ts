import {
  MODEL_TIER_PREFIX,
  parseModelTierRef,
  type ConversationSummary,
  type HostModelsSlice,
  type Profile,
} from '@helmx/protocol/browser'
import type { OverrideChainLayer } from '../centers/CenterPrimitives.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { resolveEffectiveProfileModel } from '../profiles/profile-center-model.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'

export interface ModelThinkingRow {
  model: string
  level: string
}

export type ModelThinkingRowIssue =
  | { kind: 'missingLevel'; model: string }
  | { kind: 'duplicate'; model: string }

export function rowsFromModelThinkingLevels(map: Record<string, string> | undefined): ModelThinkingRow[] {
  return map === undefined ? [] : Object.keys(map).sort().map((model) => ({ model, level: map[model] ?? '' }))
}

export function reviewModelThinkingRows(rows: ReadonlyArray<ModelThinkingRow>): ModelThinkingRowIssue | null {
  const seen = new Set<string>()
  for (const row of rows) {
    if (row.model === '') continue
    if (row.level === '') return { kind: 'missingLevel', model: row.model }
    if (seen.has(row.model)) return { kind: 'duplicate', model: row.model }
    seen.add(row.model)
  }
  return null
}

export function findInvalidModelThinkingRowIndices(rows: ReadonlyArray<ModelThinkingRow>): Set<number> {
  const invalid = new Set<number>()
  const firstIndexByModel = new Map<string, number>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (row.model === '') continue
    if (row.level === '') invalid.add(i)
    const first = firstIndexByModel.get(row.model)
    if (first !== undefined) {
      invalid.add(first)
      invalid.add(i)
    } else {
      firstIndexByModel.set(row.model, i)
    }
  }
  return invalid
}

export function modelThinkingLevelsFromRows(rows: ReadonlyArray<ModelThinkingRow>): Record<string, string> {
  const levels: Record<string, string> = {}
  for (const row of rows) if (row.model !== '') levels[row.model] = row.level
  return levels
}

export type GlobalDefaultsSettingSectionId = 'override' | 'defaultModel' | 'compaction' | 'perModel'

export function matchGlobalDefaultsSections(
  query: string,
  t: WebMessageTranslator,
): Record<GlobalDefaultsSettingSectionId, boolean> {
  const needle = query.trim()
  if (needle === '') {
    return { override: true, defaultModel: true, compaction: true, perModel: true }
  }
  const match = (fields: ReadonlyArray<string>) => matchesNormalizedQuery(needle, fields)
  return {
    override: match([
      t('models.defaults.overrideTitle'),
      t('models.defaults.inheritanceChain'),
      'global',
      'profile',
      'session',
      'temporary',
      'override',
      '覆盖',
      '继承',
      '全局',
      '角色',
      '会话',
      '临时',
    ]),
    defaultModel: match([
      t('models.defaults.modelLabel'),
      t('models.defaults.modelHint'),
      'defaultModel',
      'thinking',
      '默认模型',
    ]),
    compaction: match([
      t('models.defaults.compactionLabel'),
      t('models.defaults.compactionHint'),
      t('models.defaults.advancedTitle'),
      'compaction',
      '压缩',
      '高级',
    ]),
    perModel: match([
      t('models.defaults.perModelTitle'),
      t('models.defaults.perModelHelp'),
      t('models.defaults.advancedTitle'),
      'thinking',
      'per-model',
      '思考',
      '高级',
    ]),
  }
}

export interface GlobalDefaultsOverrideOverview {
  layers: OverrideChainLayer[]
  effectiveModelLabel: string
  effectiveSourceLabel: string
  profileOverrideCount: number
  profileInheritCount: number
  sessionOverrideCount: number
  tempOverrideCount: number
}

export function buildGlobalDefaultsOverrideOverview(
  input: {
    globalModel: string
    globalThinkingLevel: string
    profiles: ReadonlyArray<Profile>
    conversations: ReadonlyArray<ConversationSummary>
    previewProfileId?: string
    catalog?: Pick<HostModelsSlice, 'models' | 'modelTiers' | 'modelThinkingLevels'>
  },
  t: WebMessageTranslator,
): GlobalDefaultsOverrideOverview {
  const globalTrimmed = input.globalModel.trim()
  let profileOverrideCount = 0
  let profileInheritCount = 0
  for (const p of input.profiles) {
    const bound = (p.defaultModel ?? p.model ?? '').trim()
    if (bound !== '') profileOverrideCount += 1
    else profileInheritCount += 1
  }
  let sessionOverrideCount = 0
  let tempOverrideCount = 0
  for (const c of input.conversations) {
    if (c.tags?.includes('archived')) continue
    if (c.runtimeModelOverride === true) tempOverrideCount += 1
    if (typeof c.modelOverride === 'string' && c.modelOverride.trim() !== '') sessionOverrideCount += 1
  }

  const resolveTierTarget = (modelRef: string | undefined): string | undefined => {
    if (!modelRef || parseModelTierRef(modelRef) === undefined) return undefined
    const tierId = modelRef.slice(`${MODEL_TIER_PREFIX}/`.length)
    return input.catalog?.modelTiers?.find((item) => item.id === tierId)?.model || undefined
  }
  const formatModelAndLevel = (modelRef: string | undefined, thinkingLevel: string | undefined): string => {
    if (!modelRef) return t('models.defaults.notSet')
    const tierTarget = resolveTierTarget(modelRef)
    const withLevel = `${modelRef}${thinkingLevel ? ` (${thinkingLevel})` : ''}`
    return tierTarget ? `${withLevel} -> ${tierTarget}` : withLevel
  }

  const previewProfile =
    input.previewProfileId !== undefined && input.previewProfileId !== ''
      ? input.profiles.find((p) => p.id === input.previewProfileId)
      : undefined
  const previewProfileBound = previewProfile ? (previewProfile.defaultModel ?? previewProfile.model ?? '').trim() : ''
  const defaultBaseline =
    globalTrimmed !== '' || input.globalThinkingLevel !== ''
      ? { defaultModel: globalTrimmed, defaultThinkingLevel: input.globalThinkingLevel }
      : null
  const previewEffective =
    previewProfile !== undefined
      ? resolveEffectiveProfileModel(previewProfile, defaultBaseline, input.catalog)
      : undefined

  const effectiveForPreview =
    previewEffective !== undefined
      ? formatModelAndLevel(previewEffective.model, previewEffective.thinkingLevel)
      : formatModelAndLevel(globalTrimmed || undefined, input.globalThinkingLevel || undefined)

  const effectiveSourceLabel =
    previewProfile !== undefined
      ? previewEffective?.source === 'bound'
        ? t('models.defaults.sourceProfile', { name: previewProfile.name || previewProfile.id })
        : globalTrimmed !== ''
          ? t('models.defaults.sourceGlobal')
          : t('models.defaults.notSet')
      : globalTrimmed !== ''
        ? t('models.defaults.sourceGlobal')
        : t('models.defaults.notSet')

  const globalValueText = formatModelAndLevel(globalTrimmed || undefined, input.globalThinkingLevel || undefined)

  const profileValueText =
    previewProfile !== undefined
      ? previewProfileBound !== ''
        ? formatModelAndLevel(previewEffective?.model, previewEffective?.thinkingLevel)
        : t('models.defaults.inheritGlobalTag')
      : t('models.defaults.profileSummaryCount', {
          overridden: profileOverrideCount,
          total: input.profiles.length,
        })

  const layers: OverrideChainLayer[] = [
    {
      id: 'global',
      label: t('models.override.layerGlobal'),
      value: globalValueText,
      state:
        globalTrimmed === ''
          ? 'unset'
          : previewProfile !== undefined && previewProfileBound !== ''
            ? 'overridden'
            : 'active',
    },
    {
      id: 'profile',
      label: t('models.override.layerProfile'),
      value: profileValueText,
      state:
        previewProfile !== undefined
          ? previewProfileBound !== ''
            ? 'active'
            : 'unset'
          : profileOverrideCount > 0
            ? 'summary'
            : 'unset',
    },
    {
      id: 'session',
      label: t('models.override.layerSession'),
      value:
        sessionOverrideCount > 0
          ? t('models.defaults.activeCount', { count: sessionOverrideCount })
          : t('models.override.none'),
      state: sessionOverrideCount > 0 ? 'summary' : 'unset',
    },
    {
      id: 'temp',
      label: t('models.override.layerTemp'),
      value:
        tempOverrideCount > 0
          ? t('models.defaults.activeCount', { count: tempOverrideCount })
          : t('models.override.none'),
      state: tempOverrideCount > 0 ? 'summary' : 'unset',
    },
  ]

  return {
    layers,
    effectiveModelLabel: effectiveForPreview,
    effectiveSourceLabel,
    profileOverrideCount,
    profileInheritCount,
    sessionOverrideCount,
    tempOverrideCount,
  }
}
