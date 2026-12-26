import type { SkillFilePresentation, SkillFilePresentations, SkillScopeTarget, SkillSummary } from '@helmx/protocol/browser'
import type { BadgeTone } from '@helmx/ui'
import type { SkillKitStatusSummary } from './status.ts'
import type { KitTranslator } from './copy.ts'

import { SKILL_KIT_MANIFEST_PATH as MANIFEST } from '../status-values.js'

const normalized = (path: string) => path.trim().replaceAll('\\', '/').replace(/^\.\//, '')
export const hasManifest = (skill: SkillSummary) => skill.references.some(path => normalized(path) === MANIFEST)

function filePresentation(path: string): SkillFilePresentation {
  const parts = path.split('/')
  if (parts.length === 2) return { group: 'helmx/', groupIcon: 'boxes', order: 30, ...(path === MANIFEST && { icon: 'boxes' }) }
  if (parts[1] === 'profiles') return { group: 'helmx/profiles/', groupIcon: 'bot', order: 40 }
  if (parts[1] === 'templates') return { group: 'helmx/templates/', groupIcon: 'layers', order: 50 }
  if (parts[1] === 'plugins' && parts.length >= 4) return { group: `helmx/plugins/${parts[2]}/`, groupIcon: 'puzzle', order: 60 }
  return { group: `helmx/${parts[1]}/`, groupIcon: 'folder', order: 65 }
}

export function kitFiles(skills: readonly SkillSummary[]): SkillFilePresentations {
  const files = new Map<string, Map<string, SkillFilePresentation>>()
  for (const skill of skills) {
    if (!hasManifest(skill)) continue
    const entries = new Map<string, SkillFilePresentation>()
    for (const ref of skill.references) {
      const path = normalized(ref)
      if (path.startsWith('helmx/')) entries.set(ref, filePresentation(path))
    }
    files.set(skill.id, entries)
  }
  return files
}

export interface SkillKitBadgeDescriptor { label: string; tone: BadgeTone; icon: 'boxes' | 'alert-triangle'; title: string; needsSync: boolean }

export const isSkillKitPendingSync = (kitStatus: SkillKitStatusSummary | undefined): boolean =>
  kitStatus !== undefined && (kitStatus.status === 'uninstalled' || kitStatus.status === 'outdated')

export function formatSkillKitAssetSummary(kitStatus: SkillKitStatusSummary, t: KitTranslator): string {
  const parts: string[] = []
  if (kitStatus.profiles.length > 0) parts.push(t('assetProfiles', { count: kitStatus.profiles.length }))
  if (kitStatus.templates.length > 0) parts.push(t('assetTemplates', { count: kitStatus.templates.length }))
  if (kitStatus.plugins.length > 0) parts.push(t('assetPlugins', { count: kitStatus.plugins.length }))
  return parts.join(' · ')
}

export function getSkillKitBadge(hasKitManifest: boolean, kitStatus: SkillKitStatusSummary | undefined, t: KitTranslator): SkillKitBadgeDescriptor | null {
  if (kitStatus !== undefined) {
    if (kitStatus.status === 'invalid_manifest') {
      return {
        label: t('badgeInvalid'), tone: 'warn', icon: 'alert-triangle', needsSync: false,
        title: kitStatus.error ? t('invalidManifestDetail', { error: kitStatus.error }) : t('badgeInvalidTitle'),
      }
    }
    const assetSummary = formatSkillKitAssetSummary(kitStatus, t)
    const pending = isSkillKitPendingSync(kitStatus)
    const baseTitle = t(kitStatus.status === 'uninstalled' ? 'statusUninstalledTitle' : kitStatus.status === 'outdated' ? 'statusOutdatedTitle' : 'statusUpToDateTitle')
    return {
      label: t(pending ? 'badgePendingSync' : 'badge'),
      tone: pending ? 'accent' : 'neutral', icon: 'boxes', needsSync: pending,
      title: assetSummary !== '' ? `${baseTitle} (${assetSummary})` : baseTitle,
    }
  }
  return hasKitManifest ? { label: t('badge'), tone: 'neutral', icon: 'boxes', title: t('badgeTitle'), needsSync: false } : null
}

export const buildSkillKitSyncDraft = (skillId: string, t: KitTranslator, scope: SkillScopeTarget): string =>
  t('syncDraftPrompt', { id: skillId, scope: JSON.stringify(scope) })
