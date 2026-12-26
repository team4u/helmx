import { isRecord } from '@helmx/plugin-client'
import type { SkillKitStatusSummary as KitStatus } from '../contract.js'
import { SKILL_KIT_ASSET_STATUSES, SKILL_KIT_PLUGIN_STATUSES, SKILL_KIT_STATUSES, SKILL_KIT_SOURCES, type SkillKitStatus } from '../status-values.js'
import type { KitTranslator } from './copy.ts'

type SkillKitSource = (typeof SKILL_KIT_SOURCES)[number]
interface SkillKitAssetStatus { id: string; status: string }
export interface SkillKitStatusSummary extends Pick<KitStatus, 'skillId' | 'source' | 'version' | 'status' | 'error'> {
  profiles: SkillKitAssetStatus[]; templates: SkillKitAssetStatus[]; plugins: SkillKitAssetStatus[]
}
export interface SkillKitsResponse { kits: SkillKitStatusSummary[] }

const STATUS_VALUES = new Set(SKILL_KIT_STATUSES)
const SOURCE_VALUES = new Set(SKILL_KIT_SOURCES)
const kitsError = (t: KitTranslator, detail: string): Error => new Error(t('invalid', { detail }))

function parseKitAssetList(raw: unknown, field: 'profiles' | 'templates' | 'plugins', index: number, t: KitTranslator): SkillKitAssetStatus[] {
  if (!Array.isArray(raw)) throw kitsError(t, t('assetsArrayRequired', { index, field }))
  const statuses: readonly string[] = field === 'plugins' ? SKILL_KIT_PLUGIN_STATUSES : SKILL_KIT_ASSET_STATUSES
  return raw.map((item, assetIndex) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.status !== 'string' || !statuses.includes(item.status)) {
      throw kitsError(t, t('assetEntryInvalid', { index, field, assetIndex }))
    }
    return { id: item.id, status: item.status }
  })
}

function parseSkillKitEntry(raw: unknown, index: number, t: KitTranslator): SkillKitStatusSummary {
  if (!isRecord(raw)) throw kitsError(t, t('entryNotObject', { index }))
  const { skillId, source, version, status, error, profiles, templates, plugins } = raw
  if (typeof skillId !== 'string' || !skillId.trim()) throw kitsError(t, t('skillIdRequired', { index }))
  if (typeof status !== 'string' || !STATUS_VALUES.has(status as SkillKitStatus)) throw kitsError(t, t('statusInvalid', { index }))
  if (source !== undefined && (typeof source !== 'string' || !SOURCE_VALUES.has(source as SkillKitSource))) throw kitsError(t, t('sourceInvalid', { index }))
  if (version !== undefined && typeof version !== 'string') throw kitsError(t, t('versionInvalid', { index }))
  if (error !== undefined && typeof error !== 'string') throw kitsError(t, t('errorInvalid', { index }))
  return {
    skillId, status: status as SkillKitStatus,
    ...(source !== undefined ? { source: source as SkillKitSource } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(error !== undefined ? { error } : {}),
    profiles: parseKitAssetList(profiles, 'profiles', index, t),
    templates: parseKitAssetList(templates, 'templates', index, t),
    plugins: parseKitAssetList(plugins, 'plugins', index, t),
  }
}

export function parseSkillKitsResponse(raw: unknown, t: KitTranslator): SkillKitsResponse {
  if (!isRecord(raw)) throw kitsError(t, t('notObject'))
  if (!Array.isArray(raw.kits)) throw kitsError(t, t('kitsArrayRequired'))
  return { kits: raw.kits.map((entry, index) => parseSkillKitEntry(entry, index, t)) }
}
