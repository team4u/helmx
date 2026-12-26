import { isBuiltinNamespace, isCoreNamespace, isReservedPluginNamespace, isValidCoreOwnerId, type SkillSummary } from '@helmx/protocol/browser'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { assetsApi } from '../lib/api.js'
import type { ResolvedTarget } from '../lib/types.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'
import { isNodeSourceSkill } from './skill-scope-model.js'

export type SkillCategoryTab = 'all' | 'core' | 'builtin' | 'plugins' | 'agents' | 'node' | 'workspace'

export const isSkillAgents = (skill: SkillSummary): boolean => skill.source === 'agents'
const isDiscoverySkill = (skill: SkillSummary): boolean => isNodeSourceSkill(skill) || isSkillAgents(skill)
export const isSkillCore = (skill: SkillSummary): boolean => !isDiscoverySkill(skill) && Boolean(skill.managedByPlugin && isValidCoreOwnerId(skill.managedByPlugin))
export const isSkillBuiltin = (skill: SkillSummary): boolean => !isDiscoverySkill(skill) && Boolean(skill.managedByPlugin && isBuiltinNamespace(skill.managedByPlugin))
export const isSkillPlugin = (skill: SkillSummary): boolean => !isDiscoverySkill(skill) && Boolean(skill.managedByPlugin && !isReservedPluginNamespace(skill.managedByPlugin))
export const isSkillWorkspace = (skill: SkillSummary): boolean => !skill.managedByPlugin && !isDiscoverySkill(skill)

const TAB_PREDICATES: Record<Exclude<SkillCategoryTab, 'all'>, (s: SkillSummary) => boolean> = {
  core: isSkillCore, builtin: isSkillBuiltin, plugins: isSkillPlugin, agents: isSkillAgents, node: isNodeSourceSkill, workspace: isSkillWorkspace,
}
export const isSkillInTab = (skill: SkillSummary, tab: SkillCategoryTab): boolean => tab === 'all' ? true : (TAB_PREDICATES[tab]?.(skill) ?? false)

export function filterSkills(skills: SkillSummary[], options: { query: string; categoryTab: SkillCategoryTab }): SkillSummary[] {
  if (!Array.isArray(skills)) return []
  const tab = options.categoryTab ?? 'all'
  return skills.filter((s) => (tab === 'all' || isSkillInTab(s, tab)) &&
    matchesNormalizedQuery(options.query ?? '', [s.id, s.name, s.description, ...(Array.isArray(s.references) ? s.references : [])]))
}

function skillCountCategory(s: SkillSummary): Exclude<SkillCategoryTab, 'all'> {
  if (isNodeSourceSkill(s)) return 'node'
  if (isSkillAgents(s)) return 'agents'
  if (isSkillCore(s)) return 'core'
  if (isSkillBuiltin(s)) return 'builtin'
  if (isSkillPlugin(s)) return 'plugins'
  return 'workspace'
}

export function buildSkillCategoryCounts(skills: SkillSummary[]): Record<SkillCategoryTab, number> {
  const list = Array.isArray(skills) ? skills : []
  const counts: Record<SkillCategoryTab, number> = { all: list.length, core: 0, builtin: 0, plugins: 0, agents: 0, node: 0, workspace: 0 }
  for (const s of list) counts[skillCountCategory(s)] += 1
  return counts
}

export function getSkillSourceBadge(skill: SkillSummary, t: WebMessageTranslator): { label: string; variant: 'core' | 'builtin' | 'workspace' | 'plugin' | 'agents' | 'node' } {
  const category = skillCountCategory(skill)
  return category === 'plugins'
    ? { label: skill.managedByPlugin ?? t('skills.category.plugins'), variant: 'plugin' }
    : { label: skillCategoryTabLabel(category, t), variant: category }
}

const TAB_LABEL_KEYS: Record<SkillCategoryTab, WebMessageKey> = {
  all: 'common.all', core: 'skills.category.core', builtin: 'common.builtIn', plugins: 'skills.category.plugins',
  agents: 'skills.category.shared', node: 'skills.category.node', workspace: 'skills.category.workspace',
}
export const skillCategoryTabLabel = (tab: SkillCategoryTab, t: WebMessageTranslator): string => t(TAB_LABEL_KEYS[tab])

export function resolveSkillOwnerTarget(managedByPlugin: string | undefined): Extract<ResolvedTarget, { kind: 'plugins' }> | null {
  const owner = managedByPlugin?.trim() ?? ''
  if (!owner) return null
  if (isCoreNamespace(owner)) return isValidCoreOwnerId(owner) ? { kind: 'plugins', tab: 'core', coreOwner: owner } : null
  return { kind: 'plugins', pluginId: owner }
}

export const skillsApi = { read: (id: string, path?: string) => assetsApi.readSkill(id, path) }
