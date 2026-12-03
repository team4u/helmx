/**
 * Skill center pure-function model and category filtering.
 *
 * Provides skill category derivation, multi-dimension search (name / ID /
 * description / reference files), source distinction and metric summaries.
 * Follows the web Fast Refresh rule: pure functions, constants and data
 * models live here, never mixed into components.
 */
import {
  isBuiltinNamespace,
  isCoreNamespace,
  isReservedPluginNamespace,
  isValidCoreOwnerId,
  type SkillSummary,
} from '@helmx/protocol/browser'
import type { BadgeTone } from '@helmx/ui'
import { assetsApi } from '../lib/api.js'
import type { ResolvedTarget } from '../lib/types.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isNodeSourceSkill } from './skill-scope-model.js'
import type { SkillKitAssetStatus, SkillKitStatus, SkillKitStatusSummary } from './skill-kits-api.js'
import {
  SKILL_KIT_MANIFEST_PATH,
  summarizeSkillReferences,
  type SkillReferenceSummary,
} from './skill-reader-model.js'

export { SKILL_KIT_MANIFEST_PATH, summarizeSkillReferences }
export type { SkillKitAssetStatus, SkillKitStatus, SkillKitStatusSummary, SkillReferenceSummary }

/** Default local assistant profile ID for companion kit sync handoff (`#/a/assistant`). */
export const DEFAULT_KIT_SYNC_PROFILE_ID = 'assistant'

export type SkillCategoryTab = 'all' | 'core' | 'builtin' | 'plugins' | 'agents' | 'node' | 'workspace'

export interface SkillFilterOptions {
  query: string
  categoryTab: SkillCategoryTab
}

/**
 * Whether the skill is a kernel-owned core skill:
 * - managedByPlugin is a valid `core:<domain>` owner (and not from a discovery source root)
 */
export function isSkillCore(skill: SkillSummary): boolean {
  return (
    !isNodeSourceSkill(skill) &&
    !isSkillAgents(skill) &&
    Boolean(skill.managedByPlugin && isValidCoreOwnerId(skill.managedByPlugin))
  )
}

/**
 * Whether the skill is managed by a built-in plugin:
 * - managedByPlugin starts with 'builtin:' (and not from a discovery source root)
 */
export function isSkillBuiltin(skill: SkillSummary): boolean {
  return (
    !isNodeSourceSkill(skill) &&
    !isSkillAgents(skill) &&
    Boolean(skill.managedByPlugin && isBuiltinNamespace(skill.managedByPlugin))
  )
}

/**
 * Whether the skill is managed by a third-party / external plugin:
 * - managedByPlugin set and not in host-reserved namespaces (`builtin:` or `core:`)
 */
export function isSkillPlugin(skill: SkillSummary): boolean {
  return (
    !isNodeSourceSkill(skill) &&
    !isSkillAgents(skill) &&
    Boolean(skill.managedByPlugin && !isReservedPluginNamespace(skill.managedByPlugin))
  )
}

/**
 * Whether the skill comes from the machine-level shared root
 * (~/.agents/skills, the pi ecosystem skill library):
 * - source === 'agents'
 */
export function isSkillAgents(skill: SkillSummary): boolean {
  return skill.source === 'agents'
}

/**
 * Whether the skill is private to the local workspace:
 * - no managedByPlugin and not from a discovery source root (shared / node)
 */
export function isSkillWorkspace(skill: SkillSummary): boolean {
  return !skill.managedByPlugin && !isSkillAgents(skill) && !isNodeSourceSkill(skill)
}

/** Whether the skill matches the given category pill tab. */
export function isSkillInTab(skill: SkillSummary, tab: SkillCategoryTab): boolean {
  if (tab === 'all') return true
  if (tab === 'core') return isSkillCore(skill)
  if (tab === 'builtin') return isSkillBuiltin(skill)
  if (tab === 'workspace') return isSkillWorkspace(skill)
  if (tab === 'plugins') return isSkillPlugin(skill)
  if (tab === 'agents') return isSkillAgents(skill)
  if (tab === 'node') return isNodeSourceSkill(skill)
  return false
}

/**
 * Filter the skill list by multiple conditions (pure; returns a new array,
 * never mutates the input).
 *
 * Search match scopes:
 * - skill.id
 * - skill.name
 * - skill.description
 * - each skill.references path
 */
export function filterSkills(
  skills: SkillSummary[],
  options: { query: string; categoryTab: SkillCategoryTab },
): SkillSummary[] {
  if (!Array.isArray(skills)) return []
  const query = (options.query ?? '').trim().toLowerCase()
  const tab = options.categoryTab ?? 'all'

  return skills.filter((skill) => {
    // 1. Category tab filter
    if (tab !== 'all' && !isSkillInTab(skill, tab)) {
      return false
    }

    // 2. Keyword search
    if (query) {
      const matchId = (skill.id ?? '').toLowerCase().includes(query)
      const matchName = (skill.name ?? '').toLowerCase().includes(query)
      const matchDesc = (skill.description ?? '').toLowerCase().includes(query)
      const matchRefs = Array.isArray(skill.references) && skill.references.some((ref) => (ref ?? '').toLowerCase().includes(query))
      if (!matchId && !matchName && !matchDesc && !matchRefs) {
        return false
      }
    }

    return true
  })
}

/**
 * The one category a skill is counted under (the count tabs partition the list, so every skill must land
 * in exactly one): discovery sources win over managed owners, then the owner namespace decides; a skill
 * that matches none — e.g. managedByPlugin set to a reserved name that is not a valid owner — counts as
 * workspace.
 */
function skillCountCategory(skill: SkillSummary): Exclude<SkillCategoryTab, 'all'> {
  if (isNodeSourceSkill(skill)) return 'node'
  if (isSkillAgents(skill)) return 'agents'
  if (isSkillCore(skill)) return 'core'
  if (isSkillBuiltin(skill)) return 'builtin'
  if (isSkillPlugin(skill)) return 'plugins'
  return 'workspace'
}

/** Count skills per category tab. */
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
  for (const skill of list) {
    counts[skillCountCategory(skill)] += 1
  }
  return counts
}

/**
 * Resolve the skill's source badge label and variant (node / agents checked
 * first: discovery-source skills never carry managedByPlugin, but they are
 * semantically their own categories, not folded into the plugin dimension).
 */
export function getSkillSourceBadge(
  skill: SkillSummary,
  t: WebMessageTranslator,
): {
  label: string
  variant: 'core' | 'builtin' | 'workspace' | 'plugin' | 'agents' | 'node'
} {
  if (isNodeSourceSkill(skill)) {
    return { label: t('skills.category.node'), variant: 'node' }
  }
  if (isSkillAgents(skill)) {
    return { label: t('skills.category.shared'), variant: 'agents' }
  }
  if (isSkillCore(skill)) {
    return { label: t('skills.category.core'), variant: 'core' }
  }
  if (isSkillBuiltin(skill)) {
    return { label: t('common.builtIn'), variant: 'builtin' }
  }
  if (isSkillPlugin(skill)) {
    return { label: skill.managedByPlugin ?? t('skills.category.plugins'), variant: 'plugin' }
  }
  return { label: t('skills.category.workspace'), variant: 'workspace' }
}

/** Localized category tab label ('all'/'builtin' reuse the common table). */
export function skillCategoryTabLabel(tab: SkillCategoryTab, t: WebMessageTranslator): string {
  switch (tab) {
    case 'all':
      return t('common.all')
    case 'core':
      return t('skills.category.core')
    case 'builtin':
      return t('common.builtIn')
    case 'plugins':
      return t('skills.category.plugins')
    case 'agents':
      return t('skills.category.shared')
    case 'node':
      return t('skills.category.node')
    case 'workspace':
      return t('skills.category.workspace')
  }
}

/**
 * Resolve the Plugin Center navigation target for a managed skill's owner
 * (`core:*` -> Core capabilities drawer; plugin ID -> Plugin detail drawer).
 */
export function resolveSkillOwnerTarget(
  managedByPlugin: string | undefined,
): Extract<ResolvedTarget, { kind: 'plugins' }> | null {
  if (managedByPlugin === undefined) return null
  const owner = managedByPlugin.trim()
  if (owner === '') return null
  if (isCoreNamespace(owner)) {
    return isValidCoreOwnerId(owner) ? { kind: 'plugins', tab: 'core', coreOwner: owner } : null
  }
  return { kind: 'plugins', pluginId: owner }
}

/** Index companion kit status summaries by `skillId` for O(1) lookup across cards and drawer. */
export function indexSkillKitsBySkillId(
  kits: readonly SkillKitStatusSummary[] | null | undefined,
): ReadonlyMap<string, SkillKitStatusSummary> {
  const map = new Map<string, SkillKitStatusSummary>()
  if (!Array.isArray(kits)) return map
  for (const kit of kits) {
    if (kit.skillId !== '') {
      map.set(kit.skillId, kit)
    }
  }
  return map
}

/** Whether a companion kit currently requires user-triggered assistant synchronization. */
export function isSkillKitPendingSync(kitStatus: SkillKitStatusSummary | undefined): boolean {
  return kitStatus !== undefined && (kitStatus.status === 'uninstalled' || kitStatus.status === 'outdated')
}

/** Build a compact localized summary of companion kit asset counts (profiles / templates / plugins). */
export function formatSkillKitAssetSummary(
  kitStatus: SkillKitStatusSummary,
  t: WebMessageTranslator,
): string {
  const parts: string[] = []
  if (kitStatus.profiles.length > 0) {
    parts.push(t('skills.kit.assetProfiles', { count: kitStatus.profiles.length }))
  }
  if (kitStatus.templates.length > 0) {
    parts.push(t('skills.kit.assetTemplates', { count: kitStatus.templates.length }))
  }
  if (kitStatus.plugins.length > 0) {
    parts.push(t('skills.kit.assetPlugins', { count: kitStatus.plugins.length }))
  }
  return parts.join(' · ')
}

export interface SkillKitBadgeDescriptor {
  label: string
  tone: BadgeTone
  icon: 'boxes' | 'alert-triangle'
  title: string
  needsSync: boolean
}

/**
 * Derive the restrained companion-kit `<Badge>` descriptor for SkillCard and SkillDetailDrawer.
 * Returns `null` for ordinary skills without `helmx/kit.json` and without kit status metadata.
 */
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
    if (kitStatus.status === 'uninstalled' || kitStatus.status === 'outdated') {
      const baseTitle =
        kitStatus.status === 'uninstalled'
          ? t('skills.kit.statusUninstalledTitle')
          : t('skills.kit.statusOutdatedTitle')
      return {
        label: t('skills.kit.badgePendingSync'),
        tone: 'accent',
        icon: 'boxes',
        title: assetSummary !== '' ? `${baseTitle} (${assetSummary})` : baseTitle,
        needsSync: true,
      }
    }
    const baseTitle = t('skills.kit.statusUpToDateTitle')
    return {
      label: t('skills.kit.badge'),
      tone: 'neutral',
      icon: 'boxes',
      title: assetSummary !== '' ? `${baseTitle} (${assetSummary})` : baseTitle,
      needsSync: false,
    }
  }

  if (hasKitManifest) {
    return {
      label: t('skills.kit.badge'),
      tone: 'neutral',
      icon: 'boxes',
      title: t('skills.kit.badgeTitle'),
      needsSync: false,
    }
  }

  return null
}

/** Build the prefilled standby composer draft prompt for handing companion kit sync to the assistant. */
export function buildSkillKitSyncDraft(skillId: string, t: WebMessageTranslator): string {
  return t('skills.kit.syncDraftPrompt', { id: skillId })
}

/** Resolve the unique Hash navigation target for default local assistant standby (`#/a/assistant`). */
export function resolveSkillKitSyncTarget(): Extract<ResolvedTarget, { kind: 'agent' }> {
  return { kind: 'agent', profileId: DEFAULT_KIT_SYNC_PROFILE_ID }
}

/** Skill HTTP API facade consumed by the skill center and drawer. */
export const skillsApi = {
  read: (id: string, path?: string) => assetsApi.readSkill(id, path),
  list: () => assetsApi.listSkills(),
}
