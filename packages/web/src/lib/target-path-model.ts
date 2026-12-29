import { encodeNavigationSegment as encodeSegment, parsePositiveSafeInt, isPlainObject, isPrototypeParamKey, resourceFields, type DraftScope } from '@helmx/protocol/browser'
import { screenDocumentQuery } from './screen-document-key.js'
import type { FocusedPanel, ResolvedTarget } from './types.js'

export const decodeSegment = (value: string): string | null => {
  try { const d = decodeURIComponent(value); return d === '' ? null : d } catch { return null }
}

const singleDecoded = (raw: string): string | null => (!raw || raw.includes('/') ? null : decodeSegment(raw))
const SETTINGS_CENTERS = new Set(['profiles', 'models', 'skills', 'nodes', 'plugins'])

export type AgentTarget = Extract<ResolvedTarget, { kind: 'agent' }>

export function isDraftScope(value: unknown): value is DraftScope {
  if (!isPlainObject(value)) return false
  const { pluginId, id } = value
  return typeof pluginId === 'string' && /^[A-Za-z0-9:_-]+$/.test(pluginId) && !isPrototypeParamKey(pluginId) &&
    typeof id === 'string' && id.trim() !== '' && id.trim() === id && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(id)
}

const workspaceIdPattern = new RegExp(String(resourceFields.id.pattern))
export const isWorkspaceId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= Number(resourceFields.id.maxLength) && workspaceIdPattern.test(value)

export function agentStandbyTarget(
  profileId: string,
  draftScope?: DraftScope,
  environment?: { nodeId?: string; cwd?: string; workspaceId?: string },
): AgentTarget {
  if (draftScope !== undefined && !isDraftScope(draftScope)) throw new Error('Invalid draftScope')
  const workspaceId = environment?.workspaceId
  if (workspaceId !== undefined && (!draftScope || !isWorkspaceId(workspaceId))) throw new Error('Invalid workspaceId')
  const nodeId = environment?.nodeId?.trim()
  const cwd = environment?.cwd?.trim()
  return {
    kind: 'agent', profileId, ...(workspaceId && { workspaceId }), ...(nodeId && { nodeId }), ...(cwd && { cwd }),
    ...(draftScope && { draftScope: { pluginId: draftScope.pluginId, id: draftScope.id } }),
  }
}

export const isDraftId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
export const draftSlot = (target: Omit<AgentTarget, 'kind'>) => target.draftId ? `draft:${target.draftId}` : agentSlot(target)

/** Deep links describe a destination even before a local draft has been selected. */
export function agentSlot({ profileId, draftScope }: Pick<AgentTarget, 'profileId' | 'draftScope'>): string {
  const profile = encodeSegment(profileId)
  return draftScope ? `${profile}/scope/${encodeSegment(draftScope.pluginId)}/${encodeSegment(draftScope.id)}` : profile
}

export function parseAgentSlot(raw: string): AgentTarget | null {
  const [profile, marker, plugin, scope, ...rest] = raw.split('/')
  const profileId = decodeSegment(profile!)
  if (!profileId) return null
  if (marker === undefined) return { kind: 'agent', profileId }
  if (marker !== 'scope' || !plugin || !scope || rest.length > 0) return null
  const draftScope = { pluginId: decodeSegment(plugin), id: decodeSegment(scope) }
  return isDraftScope(draftScope) ? { kind: 'agent', profileId, draftScope } : null
}

export function overviewTabKey({ params }: Extract<ResolvedTarget, { kind: 'overview' }>) {
  return params?.fixed === '1' && params.scope?.startsWith('groups:')
    ? `overview?scope=${encodeURIComponent(params.scope)}&fixed=1` : 'overview'
}

export type ScreenCatalog = readonly { pluginId: string; spec: { id?: string; workspaceTabs?: Parameters<typeof screenDocumentQuery>[1] } }[]
export const screenBaseKey = (pluginId: string, screenId: string): `screen:${string}` => `screen:${pluginId}/${screenId}`

function documentQuery(target: Extract<ResolvedTarget, { kind: 'screen' }>, screens?: ScreenCatalog) {
  const spec = screens?.find(e => e.pluginId === target.pluginId && e.spec.id === target.screenId)?.spec.workspaceTabs
  return screenDocumentQuery(target, spec)
}

// The two strips have distinct persisted addresses. Only the address prefix depends on placement.
export function targetToWorkspaceTabKey(target: ResolvedTarget, screens?: ScreenCatalog, panel: FocusedPanel = 'primary'): string {
  const split = panel === 'split'
  switch (target.kind) {
    case 'conversation': return `${split ? 'c:' : 'c/'}${target.conversationId}`
    case 'agent': return `${split ? 'a:' : 'agent:'}${draftSlot(target)}`
    case 'assistant': return 'assistant'
    case 'overview': return overviewTabKey(target)
    case 'screen': {
      const base = split ? `views:${target.pluginId}/${target.screenId}` : screenBaseKey(target.pluginId, target.screenId)
      const query = documentQuery(target, screens)
      return query === undefined ? base : `${base}?${query}`
    }
    default: return `settings:${target.kind}`
  }
}

// A document owns one editor across routes. Directory pages and filtered overviews
// can share a strip slot while still showing different content side by side.
export function workspaceContentKey(target: ResolvedTarget, screens?: ScreenCatalog): string {
  if (target.kind === 'agent' && target.draftId) return `agent:draft:${target.draftId}`
  const base = formatTargetValue(target)
  if (target.kind === 'agent') return JSON.stringify([base, target.nodeId, target.cwd, target.workspaceId])
  if (target.kind === 'skills') return JSON.stringify([base, target.nodeId])
  if (target.kind === 'screen' || target.kind === 'overview') {
    const document = target.kind === 'screen' && documentQuery(target, screens)
    if (document) return `${base}?${document}`
    const query = new URLSearchParams(target.params)
    query.sort()
    if (query.size) return `${base}?${query}`
  }
  return base
}

export function parseTargetValue(raw: string): ResolvedTarget | null {
  if (raw === 'assistant') return { kind: 'assistant' }
  if (raw === 'overview') return { kind: 'overview' }
  if (raw.startsWith('c/')) { const id = parsePositiveSafeInt(raw.slice(2)); return id !== null ? { kind: 'conversation', conversationId: id } : null }
  if (raw.startsWith('a/')) return parseAgentSlot(raw.slice(2))
  if (raw.startsWith('views/')) {
    const parts = raw.slice(6).split('/')
    if (parts.length !== 2) return null
    const pluginId = decodeSegment(parts[0]!), screenId = decodeSegment(parts[1]!)
    return pluginId && screenId ? { kind: 'screen', pluginId, screenId } : null
  }
  if (!raw.startsWith('settings/')) return null
  const rest = raw.slice(9)
  const slash = rest.indexOf('/')
  const center = slash === -1 ? rest : rest.slice(0, slash)
  if (!SETTINGS_CENTERS.has(center)) return null
  if (slash === -1) return { kind: center as 'profiles' | 'models' | 'skills' | 'nodes' | 'plugins' }
  const sub = rest.slice(slash + 1)
  if (!sub) return null
  const segs = sub.split('/')
  if (center === 'models') {
    if (segs[0] === 'defaults') return segs.length === 1 ? { kind: 'models', tab: 'defaults' } : null
    const providerId = decodeSegment(segs[0]!)
    if (!providerId) return null
    if (segs.length === 1) return { kind: 'models', providerId }
    return segs.length === 2 && segs[1] === 'defaults' ? { kind: 'models', providerId, tab: 'defaults' } : null
  }
  if (center === 'profiles') {
    if (segs[0] === 'templates') {
      if (segs.length === 1) return { kind: 'profiles', tab: 'templates' }
      const tid = segs.length === 2 ? decodeSegment(segs[1]!) : null
      return tid ? { kind: 'profiles', tab: 'templates', templateId: tid } : null
    }
    const pid = singleDecoded(sub)
    return pid ? { kind: 'profiles', profileId: pid } : null
  }
  if (center === 'plugins') {
    if (segs[0] === 'core') {
      if (segs.length === 1) return { kind: 'plugins', tab: 'core' }
      if (segs.length > 3) return null
      const coreOwner = decodeSegment(segs[1]!)
      if (!coreOwner) return null
      if (segs.length === 2) return { kind: 'plugins', tab: 'core', coreOwner }
      const coreAction = decodeSegment(segs[2]!)
      return coreAction ? { kind: 'plugins', tab: 'core', coreOwner, coreAction } : null
    }
    const pid = singleDecoded(sub)
    return pid ? { kind: 'plugins', pluginId: pid } : null
  }
  const subId = singleDecoded(sub)
  if (!subId) return null
  return center === 'skills' ? { kind: 'skills', skillId: subId } : { kind: 'nodes', nodeId: subId }
}

export function formatTargetValue(target: ResolvedTarget): string {
  switch (target.kind) {
    case 'conversation': return `c/${target.conversationId}`
    case 'agent': return `a/${agentSlot(target)}`
    case 'assistant': return 'assistant'
    case 'overview': return 'overview'
    case 'screen': return `views/${encodeSegment(target.pluginId)}/${encodeSegment(target.screenId)}`
    case 'plugins':
      if (target.tab === 'core' || target.coreOwner) {
        return ['settings/plugins/core', ...(target.coreOwner ? [encodeSegment(target.coreOwner), ...(target.coreAction ? [encodeSegment(target.coreAction)] : [])] : [])].join('/')
      }
      return target.pluginId && target.pluginId !== 'core' ? `settings/plugins/${encodeSegment(target.pluginId)}` : 'settings/plugins'
    case 'profiles':
      if (target.tab === 'templates' || target.templateId) return target.templateId ? `settings/profiles/templates/${encodeSegment(target.templateId)}` : 'settings/profiles/templates'
      return target.profileId && target.profileId !== 'templates' ? `settings/profiles/${encodeSegment(target.profileId)}` : 'settings/profiles'
    case 'skills': return target.skillId ? `settings/skills/${encodeSegment(target.skillId)}` : 'settings/skills'
    case 'nodes': return target.nodeId ? `settings/nodes/${encodeSegment(target.nodeId)}` : 'settings/nodes'
    case 'models':
      return ['settings/models', ...(target.providerId && target.providerId !== 'defaults' ? [encodeSegment(target.providerId)] : []), ...(target.tab === 'defaults' ? ['defaults'] : [])].join('/')
  }
}
