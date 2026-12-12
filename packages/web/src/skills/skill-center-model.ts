import {
  isBuiltinNamespace,
  isCoreNamespace,
  isReservedPluginNamespace,
  isValidCoreOwnerId,
  type SkillSummary,
} from '@helmx/protocol/browser'
import type { BadgeTone } from '@helmx/ui'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { assetsApi } from '../lib/api.js'
import type { ResolvedTarget } from '../lib/types.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'
import type { SkillKitAssetStatus, SkillKitStatus, SkillKitStatusSummary } from './skill-kits-api.js'
import { SKILL_KIT_MANIFEST_PATH, summarizeSkillReferences, type SkillReferenceSummary } from './skill-reader-model.js'
import { isNodeSourceSkill } from './skill-scope-model.js'

export { SKILL_KIT_MANIFEST_PATH, summarizeSkillReferences }
export type { SkillKitAssetStatus, SkillKitStatus, SkillKitStatusSummary, SkillReferenceSummary }

export const DEFAULT_KIT_SYNC_PROFILE_ID = 'assistant'
export type SkillCategoryTab = 'all' | 'core' | 'builtin' | 'plugins' | 'agents' | 'node' | 'workspace'

export const isSkillAgents = (skill: SkillSummary): boolean => skill.source === 'agents'
const isDiscoverySkill = (skill: SkillSummary): boolean => isNodeSourceSkill(skill) || isSkillAgents(skill)

export const isSkillCore = (skill: SkillSummary): boolean =>
  !isDiscoverySkill(skill) && Boolean(skill.managedByPlugin && isValidCoreOwnerId(skill.managedByPlugin))
export const isSkillBuiltin = (skill: SkillSummary): boolean =>
  !isDiscoverySkill(skill) && Boolean(skill.managedByPlugin && isBuiltinNamespace(skill.managedByPlugin))
export const isSkillPlugin = (skill: SkillSummary): boolean =>
  !isDiscoverySkill(skill) && Boolean(skill.managedByPlugin && !isReservedPluginNamespace(skill.managedByPlugin))
export const isSkillWorkspace = (skill: SkillSummary): boolean => !skill.managedByPlugin && !isDiscoverySkill(skill)

const TAB_PREDICATES: Record<Exclude<SkillCategoryTab, 'all'>, (s: SkillSummary) => boolean> = {
  core: isSkillCore,
  builtin: isSkillBuiltin,
  plugins: isSkillPlugin,
  agents: isSkillAgents,
  node: isNodeSourceSkill,
  workspace: isSkillWorkspace,
}

export function isSkillInTab(skill: SkillSummary, tab: SkillCategoryTab): boolean {
  return tab === 'all' ? true : (TAB_PREDICATES[tab]?.(skill) ?? false)
}

export function filterSkills(
  skills: SkillSummary[],
  options: { query: string; categoryTab: SkillCategoryTab },
): SkillSummary[] {
  if (!Array.isArray(skills)) return []
  const tab = options.categoryTab ?? 'all'
  return skills.filter((skill) => {
    if (tab !== 'all' && !isSkillInTab(skill, tab)) return false
    return matchesNormalizedQuery(options.query ?? '', [
      skill.id, skill.name, skill.description, ...(Array.isArray(skill.references) ? skill.references : []),
    ])
  })
}

/**
 * Count tabs partition the list so every skill lands in exactly one category:
 * discovery sources (`node` / `agents`) win over managed owners, then the owner namespace decides.
 */
function skillCountCategory(skill: SkillSummary): Exclude<SkillCategoryTab, 'all'> {
  if (isNodeSourceSkill(skill)) return 'node'
  if (isSkillAgents(skill)) return 'agents'
  if (isSkillCore(skill)) return 'core'
  if (isSkillBuiltin(skill)) return 'builtin'
  if (isSkillPlugin(skill)) return 'plugins'
  return 'workspace'
}

export function buildSkillCategoryCounts(skills: SkillSummary[]): Record<SkillCategoryTab, number> {
  const list = Array.isArray(skills) ? skills : []
  const counts: Record<SkillCategoryTab, number> = {
    all: list.length,
    core: 0,
    builtin: 0,
    workspace: 0,
    plugins: 0,
    agents: 0,
    node: 0,
  }
  for (const skill of list) counts[skillCountCategory(skill)] += 1
  return counts
}

/** Discovery sources are checked first so they remain distinct categories rather than folding into workspace. */
export function getSkillSourceBadge(
  skill: SkillSummary,
  t: WebMessageTranslator,
): { label: string; variant: 'core' | 'builtin' | 'workspace' | 'plugin' | 'agents' | 'node' } {
  if (isNodeSourceSkill(skill)) return { label: t('skills.category.node'), variant: 'node' }
  if (isSkillAgents(skill)) return { label: t('skills.category.shared'), variant: 'agents' }
  if (isSkillCore(skill)) return { label: t('skills.category.core'), variant: 'core' }
  if (isSkillBuiltin(skill)) return { label: t('common.builtIn'), variant: 'builtin' }
  if (isSkillPlugin(skill)) return { label: skill.managedByPlugin ?? t('skills.category.plugins'), variant: 'plugin' }
  return { label: t('skills.category.workspace'), variant: 'workspace' }
}

const TAB_LABEL_KEYS: Record<SkillCategoryTab, WebMessageKey> = {
  all: 'common.all',
  core: 'skills.category.core',
  builtin: 'common.builtIn',
  plugins: 'skills.category.plugins',
  agents: 'skills.category.shared',
  node: 'skills.category.node',
  workspace: 'skills.category.workspace',
}

export const skillCategoryTabLabel = (tab: SkillCategoryTab, t: WebMessageTranslator): string => t(TAB_LABEL_KEYS[tab])

export function resolveSkillOwnerTarget(
  managedByPlugin: string | undefined,
): Extract<ResolvedTarget, { kind: 'plugins' }> | null {
  const owner = managedByPlugin?.trim() ?? ''
  if (owner === '') return null
  if (isCoreNamespace(owner)) {
    return isValidCoreOwnerId(owner) ? { kind: 'plugins', tab: 'core', coreOwner: owner } : null
  }
  return { kind: 'plugins', pluginId: owner }
}

export function indexSkillKitsBySkillId(
  kits: readonly SkillKitStatusSummary[] | null | undefined,
): ReadonlyMap<string, SkillKitStatusSummary> {
  const map = new Map<string, SkillKitStatusSummary>()
  if (Array.isArray(kits)) for (const kit of kits) if (kit.skillId !== '') map.set(kit.skillId, kit)
  return map
}

export const isSkillKitPendingSync = (kitStatus: SkillKitStatusSummary | undefined): boolean =>
  kitStatus !== undefined && (kitStatus.status === 'uninstalled' || kitStatus.status === 'outdated')

export function formatSkillKitAssetSummary(kitStatus: SkillKitStatusSummary, t: WebMessageTranslator): string {
  const parts: string[] = []
  if (kitStatus.profiles.length > 0) parts.push(t('skills.kit.assetProfiles', { count: kitStatus.profiles.length }))
  if (kitStatus.templates.length > 0) parts.push(t('skills.kit.assetTemplates', { count: kitStatus.templates.length }))
  if (kitStatus.plugins.length > 0) parts.push(t('skills.kit.assetPlugins', { count: kitStatus.plugins.length }))
  return parts.join(' · ')
}

export interface SkillKitBadgeDescriptor {
  label: string
  tone: BadgeTone
  icon: 'boxes' | 'alert-triangle'
  title: string
  needsSync: boolean
}

export function getSkillKitBadge(
  hasKitManifest: boolean,
  kitStatus: SkillKitStatusSummary | undefined,
  t: WebMessageTranslator,
): SkillKitBadgeDescriptor | null {
  if (kitStatus !== undefined) {
    if (kitStatus.status === 'invalid_manifest') {
      return {
        label: t('skills.kit.badgeInvalid'),
        tone: 'warn',
        icon: 'alert-triangle',
        title: kitStatus.error
          ? t('skills.kit.invalidManifestDetail', { error: kitStatus.error })
          : t('skills.kit.badgeInvalidTitle'),
        needsSync: false,
      }
    }
    const assetSummary = formatSkillKitAssetSummary(kitStatus, t)
    const pending = isSkillKitPendingSync(kitStatus)
    const baseTitle =
      kitStatus.status === 'uninstalled'
        ? t('skills.kit.statusUninstalledTitle')
        : kitStatus.status === 'outdated'
          ? t('skills.kit.statusOutdatedTitle')
          : t('skills.kit.statusUpToDateTitle')
    return {
      label: t(pending ? 'skills.kit.badgePendingSync' : 'skills.kit.badge'),
      tone: pending ? 'accent' : 'neutral',
      icon: 'boxes',
      title: assetSummary !== '' ? `${baseTitle} (${assetSummary})` : baseTitle,
      needsSync: pending,
    }
  }
  return hasKitManifest
    ? {
        label: t('skills.kit.badge'),
        tone: 'neutral',
        icon: 'boxes',
        title: t('skills.kit.badgeTitle'),
        needsSync: false,
      }
    : null
}

export const buildSkillKitSyncDraft = (skillId: string, t: WebMessageTranslator): string =>
  t('skills.kit.syncDraftPrompt', { id: skillId })

export const resolveSkillKitSyncTarget = (): Extract<ResolvedTarget, { kind: 'agent' }> => ({
  kind: 'agent',
  profileId: DEFAULT_KIT_SYNC_PROFILE_ID,
})

export const skillsApi = {
  read: (id: string, path?: string) => assetsApi.readSkill(id, path),
}
