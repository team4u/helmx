import { isPluginSummaryActive, SKILL_KITS_PLUGIN_ID, type PluginSummary } from '@helmx/protocol/browser'
import { isPlainRecord } from '../centers/center-utils.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { assetsApi } from '../lib/api.js'
import type { SkillScope } from './skill-scope-model.js'

export type SkillKitStatus = 'uninstalled' | 'outdated' | 'up_to_date' | 'invalid_manifest'
export type SkillKitSource = 'data' | 'agents' | 'node'
export interface SkillKitAssetStatus { id: string; status: string }
export interface SkillKitStatusSummary {
  skillId: string
  source?: SkillKitSource
  version?: string
  status: SkillKitStatus
  error?: string
  profiles: SkillKitAssetStatus[]
  templates: SkillKitAssetStatus[]
  plugins: SkillKitAssetStatus[]
}
export interface SkillKitsResponse { kits: SkillKitStatusSummary[] }
export interface SkillKitsTransport {
  listKits(scope?: { nodeId?: string; cwd?: string }, opts?: { signal?: AbortSignal }): Promise<unknown>
}

const DEFAULT_SKILL_KITS_TRANSPORT: SkillKitsTransport = {
  listKits: (scope, opts) => assetsApi.listSkillKits(scope, opts),
}
const STATUS_VALUES = new Set<SkillKitStatus>(['uninstalled', 'outdated', 'up_to_date', 'invalid_manifest'])
const SOURCE_VALUES = new Set<SkillKitSource>(['data', 'agents', 'node'])
const kitsError = (t: WebMessageTranslator, detail: string): Error => new Error(t('skills.kitsApi.invalid', { detail }))

/** Kit badges and sync affordances exist only while `builtin:skill-kits` is active (never via a fallback route). */
export const isSkillKitsPluginActive = (plugins: readonly PluginSummary[]): boolean =>
  plugins.some((plugin) => plugin.id === SKILL_KITS_PLUGIN_ID && isPluginSummaryActive(plugin))

function parseKitAssetList(
  raw: unknown,
  field: 'profiles' | 'templates' | 'plugins',
  index: number,
  t: WebMessageTranslator,
): SkillKitAssetStatus[] {
  if (!Array.isArray(raw)) throw kitsError(t, t('skills.kitsApi.assetsArrayRequired', { index, field }))
  return raw.map((item, assetIndex) => {
    if (
      !isPlainRecord(item) ||
      typeof item.id !== 'string' || item.id.trim() === '' ||
      typeof item.status !== 'string' || item.status.trim() === ''
    ) {
      throw kitsError(t, t('skills.kitsApi.assetEntryInvalid', { index, field, assetIndex }))
    }
    return { id: item.id, status: item.status }
  })
}

function parseSkillKitEntry(raw: unknown, index: number, t: WebMessageTranslator): SkillKitStatusSummary {
  if (!isPlainRecord(raw)) throw kitsError(t, t('skills.kitsApi.entryNotObject', { index }))
  const { skillId, source, version, status, error, profiles, templates, plugins } = raw
  if (typeof skillId !== 'string' || skillId.trim() === '') {
    throw kitsError(t, t('skills.kitsApi.skillIdRequired', { index }))
  }
  if (typeof status !== 'string' || !STATUS_VALUES.has(status as SkillKitStatus)) {
    throw kitsError(t, t('skills.kitsApi.statusInvalid', { index }))
  }
  if (source !== undefined && (typeof source !== 'string' || !SOURCE_VALUES.has(source as SkillKitSource))) {
    throw kitsError(t, t('skills.kitsApi.sourceInvalid', { index }))
  }
  if (version !== undefined && typeof version !== 'string') {
    throw kitsError(t, t('skills.kitsApi.versionInvalid', { index }))
  }
  if (error !== undefined && typeof error !== 'string') {
    throw kitsError(t, t('skills.kitsApi.errorInvalid', { index }))
  }
  return {
    skillId,
    status: status as SkillKitStatus,
    ...(source !== undefined ? { source: source as SkillKitSource } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(error !== undefined ? { error } : {}),
    profiles: parseKitAssetList(profiles, 'profiles', index, t),
    templates: parseKitAssetList(templates, 'templates', index, t),
    plugins: parseKitAssetList(plugins, 'plugins', index, t),
  }
}

export function parseSkillKitsResponse(raw: unknown, t: WebMessageTranslator): SkillKitsResponse {
  if (!isPlainRecord(raw)) throw kitsError(t, t('skills.scopeApi.notObject'))
  if (!Array.isArray(raw.kits)) throw kitsError(t, t('skills.kitsApi.kitsArrayRequired'))
  return { kits: raw.kits.map((entry, index) => parseSkillKitEntry(entry, index, t)) }
}

export function fetchSkillKits(
  scope: Partial<SkillScope> | undefined,
  t: WebMessageTranslator,
  transport: SkillKitsTransport = DEFAULT_SKILL_KITS_TRANSPORT,
  opts?: { signal?: AbortSignal },
): Promise<SkillKitsResponse> {
  const normalizedScope =
    scope && (scope.nodeId || scope.cwd)
      ? { ...(scope.nodeId ? { nodeId: scope.nodeId } : {}), ...(scope.cwd ? { cwd: scope.cwd } : {}) }
      : undefined
  return transport.listKits(normalizedScope, opts).then((raw) => parseSkillKitsResponse(raw, t))
}
