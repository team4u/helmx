import type { SkillSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { assetsApi } from '../lib/api.js'
import type { SkillScope } from './skill-scope-model.js'

export interface ScopedSkillTransport {
  listCatalog(scope: { nodeId: string; cwd?: string }): Promise<unknown>
  readFile(id: string, path?: string, opts?: { nodeId?: string; cwd?: string }): Promise<unknown>
}

export interface ScopedSkillCatalog {
  skills: SkillSummary[]
  shadowedNodeSkillIds: string[]
  nodeUnavailable?: string
}

const DEFAULT_SCOPED_SKILL_TRANSPORT: ScopedSkillTransport = {
  listCatalog: (scope) => assetsApi.getScopedSkillCatalog(scope),
  readFile: (id, path, opts) => assetsApi.readSkill(id, path, opts),
}
const SKILL_SOURCE_VALUES = new Set(['data', 'agents', 'node'])
const catalogError = (t: WebMessageTranslator, detail: string): Error =>
  new Error(t('skills.scopeApi.catalogInvalid', { detail }))

function parseSkillSummaryEntry(raw: unknown, index: number, t: WebMessageTranslator): SkillSummary {
  if (typeof raw !== 'object' || raw === null) {
    throw catalogError(t, t('skills.scopeApi.skillEntryNotObject', { index }))
  }
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || r.id.trim() === '') {
    throw catalogError(t, t('skills.scopeApi.skillIdRequired', { index }))
  }
  if (typeof r.name !== 'string') throw catalogError(t, t('skills.scopeApi.skillNameRequired', { index }))
  if (!Array.isArray(r.references) || r.references.some((ref) => typeof ref !== 'string')) {
    throw catalogError(t, t('skills.scopeApi.skillRefsInvalid', { index }))
  }
  if (r.managedByPlugin !== undefined && typeof r.managedByPlugin !== 'string') {
    throw catalogError(t, t('skills.scopeApi.skillPluginInvalid', { index }))
  }
  if (r.source !== undefined && (typeof r.source !== 'string' || !SKILL_SOURCE_VALUES.has(r.source))) {
    throw catalogError(t, t('skills.scopeApi.skillSourceInvalid', { index }))
  }
  if (r.description !== undefined && typeof r.description !== 'string') {
    throw catalogError(t, t('skills.scopeApi.skillDescInvalid', { index }))
  }
  return {
    id: r.id,
    name: r.name,
    references: r.references as string[],
    ...(r.managedByPlugin !== undefined ? { managedByPlugin: r.managedByPlugin } : {}),
    ...(r.source !== undefined ? { source: r.source as SkillSummary['source'] } : {}),
    ...(r.description !== undefined ? { description: r.description } : {}),
  }
}

export function parseSkillCatalogResult(raw: unknown, t: WebMessageTranslator): ScopedSkillCatalog {
  if (typeof raw !== 'object' || raw === null) throw catalogError(t, t('skills.scopeApi.notObject'))
  const r = raw as Record<string, unknown>
  if (typeof r.nodeId !== 'string' || r.nodeId.trim() === '') {
    throw catalogError(t, t('skills.scopeApi.nodeIdRequired'))
  }
  if (r.cwd !== undefined && (typeof r.cwd !== 'string' || r.cwd.trim() === '')) {
    throw catalogError(t, t('skills.scopeApi.cwdInvalid'))
  }
  if (!Array.isArray(r.skills)) throw catalogError(t, t('skills.scopeApi.skillsArrayRequired'))
  const skills = r.skills.map((entry, index) => parseSkillSummaryEntry(entry, index, t))
  if (
    r.shadowedNodeSkillIds !== undefined &&
    (!Array.isArray(r.shadowedNodeSkillIds) || r.shadowedNodeSkillIds.some((id) => typeof id !== 'string'))
  ) {
    throw catalogError(t, t('skills.scopeApi.shadowedInvalid'))
  }
  if (r.nodeUnavailable !== undefined && typeof r.nodeUnavailable !== 'string') {
    throw catalogError(t, t('skills.scopeApi.nodeUnavailableInvalid'))
  }
  return {
    skills,
    shadowedNodeSkillIds: (r.shadowedNodeSkillIds as string[] | undefined) ?? [],
    ...(r.nodeUnavailable !== undefined ? { nodeUnavailable: r.nodeUnavailable } : {}),
  }
}

export function parseSkillReadResult(raw: unknown, t: WebMessageTranslator): { text: string } {
  if (typeof raw !== 'object' || raw === null) throw new Error(t('skills.scopeApi.readNotObject'))
  const text = (raw as Record<string, unknown>).text
  if (typeof text !== 'string') throw new Error(t('skills.scopeApi.readTextInvalid'))
  return { text }
}

const scopeOpts = (scope: SkillScope) => ({ nodeId: scope.nodeId, ...(scope.cwd ? { cwd: scope.cwd } : {}) })

export function fetchScopedSkillCatalog(
  scope: SkillScope,
  t: WebMessageTranslator,
  transport: Pick<ScopedSkillTransport, 'listCatalog'> = DEFAULT_SCOPED_SKILL_TRANSPORT,
): Promise<ScopedSkillCatalog> {
  return transport.listCatalog(scopeOpts(scope)).then((raw) => parseSkillCatalogResult(raw, t))
}

export function readScopedSkillFile(
  scope: SkillScope,
  skillId: string,
  path: string | undefined,
  t: WebMessageTranslator,
  transport: Pick<ScopedSkillTransport, 'readFile'> = DEFAULT_SCOPED_SKILL_TRANSPORT,
): Promise<{ text: string }> {
  return transport.readFile(skillId, path || undefined, scopeOpts(scope)).then((raw) => parseSkillReadResult(raw, t))
}
