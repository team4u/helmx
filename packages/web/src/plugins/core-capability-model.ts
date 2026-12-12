import {
  CORE_NAMESPACE_PREFIX,
  isValidCoreOwnerId,
  type ActionManifest,
  type SkillSummary,
} from '@helmx/protocol/browser'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'

export type CoreCapabilityFilter = 'all' | 'actions' | 'skills'
export interface CoreCapabilityOwner {
  id: string
  domain: string
  name: string
  description: string
  icon: string
  actions: ActionManifest[]
  skills: SkillSummary[]
}
export interface CoreCapabilityFilterState { query?: string; filter?: CoreCapabilityFilter }
export interface CoreCapabilitySummaryStats {
  total: number
  withActions: number
  withSkills: number
  totalActions: number
  totalSkills: number
}

type CoreOwnerMetaEntry = readonly [icon: string, order: number, nameKey: WebMessageKey, descKey: WebMessageKey]
const CORE_OWNER_META: Record<string, CoreOwnerMetaEntry> = {
  conversations: [
    'message-square',
    10,
    'plugins.core.owner.conversations.name',
    'plugins.core.owner.conversations.desc',
  ],
  profiles: ['user', 20, 'plugins.core.owner.profiles.name', 'plugins.core.owner.profiles.desc'],
  models: ['cpu', 30, 'plugins.core.owner.models.name', 'plugins.core.owner.models.desc'],
  nodes: ['server', 40, 'plugins.core.owner.nodes.name', 'plugins.core.owner.nodes.desc'],
  plugins: ['puzzle', 50, 'plugins.core.owner.plugins.name', 'plugins.core.owner.plugins.desc'],
  asks: ['help-circle', 60, 'plugins.core.owner.asks.name', 'plugins.core.owner.asks.desc'],
  skills: ['sparkles', 70, 'plugins.core.owner.skills.name', 'plugins.core.owner.skills.desc'],
  templates: ['sliders', 75, 'plugins.core.owner.templates.name', 'plugins.core.owner.templates.desc'],
  host: ['terminal', 80, 'plugins.core.owner.host.name', 'plugins.core.owner.host.desc'],
}

export const isCoreNamespace = (id: string | undefined): id is string =>
  typeof id === 'string' && isValidCoreOwnerId(id)

function resolveOwnerDisplay(ownerId: string, actionCount: number, skillCount: number, t: WebMessageTranslator) {
  const domain = ownerId.slice(CORE_NAMESPACE_PREFIX.length)
  const meta = Object.hasOwn(CORE_OWNER_META, domain) ? CORE_OWNER_META[domain] : undefined
  if (meta !== undefined) {
    return { domain, icon: meta[0], order: meta[1], name: t(meta[2]), description: t(meta[3]) }
  }
  const parts: string[] = []
  if (actionCount > 0) parts.push(t('plugins.desc.actionsPart', { count: actionCount }))
  if (skillCount > 0) parts.push(t('plugins.core.skillsTitle', { count: skillCount }))
  return {
    domain,
    name: domain === '' ? 'core' : domain.charAt(0).toUpperCase() + domain.slice(1),
    description:
      parts.length > 0
        ? t('plugins.core.owner.fallbackDesc', { parts: parts.join(t('plugins.desc.listSeparator')) })
        : t('plugins.core.owner.fallbackEmptyDesc'),
    icon: 'shield',
    order: 1000,
  }
}

/**
 * Group `core:*` actions and kernel-managed skills by owner namespace.
 * Discovery-source skills (`agents` / `node`) are excluded so only Hub kernel-managed skills appear under core owners.
 */
export function buildCoreCapabilityOwners(
  actions: ReadonlyArray<ActionManifest>,
  skills: ReadonlyArray<SkillSummary>,
  t: WebMessageTranslator,
): CoreCapabilityOwner[] {
  const buckets = new Map<string, { actions: ActionManifest[]; skills: SkillSummary[] }>()
  const ensure = (id: string) => {
    let b = buckets.get(id)
    if (!b) {
      b = { actions: [], skills: [] }
      buckets.set(id, b)
    }
    return b
  }
  for (const action of actions) if (isCoreNamespace(action.pluginId)) ensure(action.pluginId).actions.push(action)
  for (const skill of skills) {
    if (skill.source !== 'agents' && skill.source !== 'node' && isCoreNamespace(skill.managedByPlugin)) {
      ensure(skill.managedByPlugin).skills.push(skill)
    }
  }
  return Array.from(buckets.entries())
    .map(([id, b]) => {
      const sortedActions = [...b.actions].sort((a, c) => a.id.localeCompare(c.id))
      const sortedSkills = [...b.skills].sort((a, c) => a.id.localeCompare(c.id))
      const d = resolveOwnerDisplay(id, sortedActions.length, sortedSkills.length, t)
      return {
        order: d.order,
        owner: {
          id,
          domain: d.domain,
          name: d.name,
          description: d.description,
          icon: d.icon,
          actions: sortedActions,
          skills: sortedSkills,
        },
      }
    })
    .sort((a, b) => a.order - b.order || a.owner.id.localeCompare(b.owner.id))
    .map((e) => e.owner)
}

export function filterCoreCapabilities(
  owners: ReadonlyArray<CoreCapabilityOwner>,
  state: CoreCapabilityFilterState,
): CoreCapabilityOwner[] {
  const query = state.query ?? ''
  const filter = state.filter ?? 'all'
  return owners.filter((owner) => {
    if (filter === 'actions' && owner.actions.length === 0) return false
    if (filter === 'skills' && owner.skills.length === 0) return false
    if (matchesNormalizedQuery(query, [owner.id, owner.domain, owner.name, owner.description])) return true
    if (
      owner.actions.some((a) =>
        matchesNormalizedQuery(query, [a.id, `${owner.id}.${a.id}`, a.description, a.cli?.command?.join(' ')]),
      )
    ) {
      return true
    }
    return owner.skills.some((s) => matchesNormalizedQuery(query, [s.id, s.name, s.description]))
  })
}

export function summarizeCoreCapabilities(owners: ReadonlyArray<CoreCapabilityOwner>): CoreCapabilitySummaryStats {
  let withActions = 0
  let withSkills = 0
  let totalActions = 0
  let totalSkills = 0
  for (const o of owners) {
    if (o.actions.length > 0) withActions++
    if (o.skills.length > 0) withSkills++
    totalActions += o.actions.length
    totalSkills += o.skills.length
  }
  return { total: owners.length, withActions, withSkills, totalActions, totalSkills }
}

const CORE_FILTER_KEYS: Record<CoreCapabilityFilter, WebMessageKey> = {
  all: 'common.all',
  actions: 'plugins.core.tabActions',
  skills: 'plugins.core.tabSkills',
}
export const coreCapabilityFilterLabel = (filter: CoreCapabilityFilter, t: WebMessageTranslator): string =>
  t(CORE_FILTER_KEYS[filter])

export function formatCoreCliCommand(action: Pick<ActionManifest, 'cli'>): string | null {
  const parts = action.cli?.command
  return Array.isArray(parts) && parts.length > 0 ? `helmx ${parts.join(' ')}` : null
}

export function formatCoreSchemaJson(schema: Record<string, unknown> | undefined): string {
  try { return JSON.stringify(schema ?? {}, null, 2) } catch { return '{}' }
}
