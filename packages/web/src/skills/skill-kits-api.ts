/**
 * Web adapter for companion skill kit status (`builtin:skill-kits.status` plugin action).
 *
 * Contract:
 * - `POST /api/actions/builtin:skill-kits/status` with `{ input: { nodeId?, cwd? } }` -> `{ kits: SkillKitStatusSummary[] }`
 * - Each item carries `{ skillId, source?, version?, status, error?, profiles, templates, plugins }`.
 *
 * Kit policy belongs to the `builtin:skill-kits` plugin: the capability exists only while that plugin is
 * enabled (no kernel core route), so consumers gate on `isSkillKitsPluginActive` and never call a fallback.
 * Validates required fields strictly at the boundary (preserving unknown extra
 * backend properties such as three-way diff snapshots); malformed responses
 * throw explicitly so callers can degrade non-blockingly with a restrained
 * diagnostic instead of silently swallowing corruption.
 */
import { isPluginSummaryActive, SKILL_KITS_ACTION_STATUS, SKILL_KITS_PLUGIN_ID, type PluginSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { pluginsApi } from '../lib/api.js'
import type { SkillScope } from './skill-scope-model.js'

export type SkillKitStatus = 'uninstalled' | 'outdated' | 'up_to_date' | 'invalid_manifest'
export type SkillKitSource = 'data' | 'agents' | 'node'

export interface SkillKitAssetStatus {
  id: string
  status: string
}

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

export interface SkillKitsResponse {
  kits: SkillKitStatusSummary[]
}

/** Injectable skill-kits transport (defaults to the `builtin:skill-kits.status` action; tests may inject a stub). */
export interface SkillKitsTransport {
  listKits(scope?: { nodeId?: string; cwd?: string }, opts?: { signal?: AbortSignal }): Promise<unknown>
}

const DEFAULT_SKILL_KITS_TRANSPORT: SkillKitsTransport = {
  listKits: (scope, opts) =>
    pluginsApi.invokeAction(SKILL_KITS_PLUGIN_ID, SKILL_KITS_ACTION_STATUS, scope ?? {}, undefined, opts),
}

/** Whether the `builtin:skill-kits` plugin is currently active (kit badges / sync affordances exist only then). */
export function isSkillKitsPluginActive(plugins: readonly PluginSummary[]): boolean {
  return plugins.some((plugin) => plugin.id === SKILL_KITS_PLUGIN_ID && isPluginSummaryActive(plugin))
}

const SKILL_KIT_STATUS_VALUES = new Set<SkillKitStatus>([
  'uninstalled',
  'outdated',
  'up_to_date',
  'invalid_manifest',
])

const SKILL_KIT_SOURCE_VALUES = new Set<SkillKitSource>(['data', 'agents', 'node'])

function kitsError(t: WebMessageTranslator, detail: string): Error {
  return new Error(t('skills.kitsApi.invalid', { detail }))
}

function parseKitAssetList(
  raw: unknown,
  fieldName: 'profiles' | 'templates' | 'plugins',
  kitIndex: number,
  t: WebMessageTranslator,
): SkillKitAssetStatus[] {
  if (!Array.isArray(raw)) {
    throw kitsError(t, t('skills.kitsApi.assetsArrayRequired', { index: kitIndex, field: fieldName }))
  }
  return raw.map((item, assetIndex) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw kitsError(
        t,
        t('skills.kitsApi.assetEntryInvalid', { index: kitIndex, field: fieldName, assetIndex }),
      )
    }
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string' || record.id.trim() === '') {
      throw kitsError(
        t,
        t('skills.kitsApi.assetEntryInvalid', { index: kitIndex, field: fieldName, assetIndex }),
      )
    }
    if (typeof record.status !== 'string' || record.status.trim() === '') {
      throw kitsError(
        t,
        t('skills.kitsApi.assetEntryInvalid', { index: kitIndex, field: fieldName, assetIndex }),
      )
    }
    return { id: record.id, status: record.status }
  })
}

function parseSkillKitEntry(raw: unknown, index: number, t: WebMessageTranslator): SkillKitStatusSummary {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw kitsError(t, t('skills.kitsApi.entryNotObject', { index }))
  }
  const record = raw as Record<string, unknown>
  const { skillId, source, version, status, error, profiles, templates, plugins } = record
  if (typeof skillId !== 'string' || skillId.trim() === '') {
    throw kitsError(t, t('skills.kitsApi.skillIdRequired', { index }))
  }
  if (typeof status !== 'string' || !SKILL_KIT_STATUS_VALUES.has(status as SkillKitStatus)) {
    throw kitsError(t, t('skills.kitsApi.statusInvalid', { index }))
  }
  if (source !== undefined && (typeof source !== 'string' || !SKILL_KIT_SOURCE_VALUES.has(source as SkillKitSource))) {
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
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw kitsError(t, t('skills.scopeApi.notObject'))
  }
  const record = raw as Record<string, unknown>
  if (!Array.isArray(record.kits)) {
    throw kitsError(t, t('skills.kitsApi.kitsArrayRequired'))
  }
  return {
    kits: record.kits.map((entry, index) => parseSkillKitEntry(entry, index, t)),
  }
}

/** Fetch companion skill kits status for Hub (scope undefined) or a target node/cwd scope. */
export function fetchSkillKits(
  scope: Partial<SkillScope> | undefined,
  t: WebMessageTranslator,
  transport: SkillKitsTransport = DEFAULT_SKILL_KITS_TRANSPORT,
  opts?: { signal?: AbortSignal },
): Promise<SkillKitsResponse> {
  const normalizedScope =
    scope !== undefined && (scope.nodeId || scope.cwd)
      ? {
          ...(scope.nodeId !== undefined && scope.nodeId !== '' ? { nodeId: scope.nodeId } : {}),
          ...(scope.cwd !== undefined && scope.cwd !== '' ? { cwd: scope.cwd } : {}),
        }
      : undefined
  return transport.listKits(normalizedScope, opts).then((raw) => parseSkillKitsResponse(raw, t))
}
