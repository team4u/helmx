import { isRecord } from '@helmx/plugin-client'
import type { KitTranslator } from './copy.ts'

export type SkillKitStatus = 'uninstalled' | 'outdated' | 'up_to_date' | 'invalid_manifest'
export type SkillKitSource = 'data' | 'agents' | 'node'
export interface SkillKitAssetStatus { id: string; status: string }
export interface SkillKitStatusSummary {
  skillId: string; source?: SkillKitSource; version?: string; status: SkillKitStatus; error?: string
  profiles: SkillKitAssetStatus[]; templates: SkillKitAssetStatus[]; plugins: SkillKitAssetStatus[]
}
export interface SkillKitsResponse { kits: SkillKitStatusSummary[] }

const STATUS_VALUES = new Set<SkillKitStatus>(['uninstalled', 'outdated', 'up_to_date', 'invalid_manifest'])
const SOURCE_VALUES = new Set<SkillKitSource>(['data', 'agents', 'node'])
const kitsError = (t: KitTranslator, detail: string): Error => new Error(t('invalid', { detail }))

function parseKitAssetList(raw: unknown, field: 'profiles' | 'templates' | 'plugins', index: number, t: KitTranslator): SkillKitAssetStatus[] {
  if (!Array.isArray(raw)) throw kitsError(t, t('assetsArrayRequired', { index, field }))
  return raw.map((item, assetIndex) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.status !== 'string' || !item.status.trim()) {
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
