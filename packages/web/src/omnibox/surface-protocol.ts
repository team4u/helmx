import type { ConversationSummary, HelmxLocale, OmniboxSurfaceContext } from '@helmx/protocol/browser'
import { isPrototypeParamKey, type ResolvedTarget } from '../lib/types.js'

const MAX_ID = 128
const MAX_ENTITY = 256
const MAX_PARAM_KEYS = 8
const MAX_PARAM_LEN = 128
const MAX_PARAMS_JSON = 4096
// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/

export function sanitizeSurfaceField(raw: string | undefined, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 || trimmed.length > maxLength || SINGLE_LINE_CONTROL_RE.test(trimmed) ? undefined : trimmed
}

export function sanitizeSurfaceParams(
  raw: Record<string, string | undefined> | undefined,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, val] of Object.entries(raw)) {
    if (count >= MAX_PARAM_KEYS) break
    if (typeof val !== 'string') continue
    const k = key.trim()
    const v = val.trim()
    if (!k || !v || k.length > MAX_PARAM_LEN || v.length > MAX_PARAM_LEN ||
        SINGLE_LINE_CONTROL_RE.test(k) || SINGLE_LINE_CONTROL_RE.test(v) || isPrototypeParamKey(k)) {
      continue
    }
    if (JSON.stringify({ ...out, [k]: v }).length > MAX_PARAMS_JSON) break
    out[k] = v
    count += 1
  }
  return count > 0 ? out : undefined
}

function surface(
  kind: OmniboxSurfaceContext['kind'],
  fields: { conversationId?: number; pluginId?: string; screenId?: string; profileId?: string; entityId?: string; params?: Record<string, string | undefined> },
): OmniboxSurfaceContext {
  const pluginId = sanitizeSurfaceField(fields.pluginId, MAX_ID)
  const screenId = sanitizeSurfaceField(fields.screenId, MAX_ENTITY)
  const profileId = sanitizeSurfaceField(fields.profileId, MAX_ID)
  const entityId = sanitizeSurfaceField(fields.entityId, MAX_ENTITY)
  const params = sanitizeSurfaceParams(fields.params)
  return {
    kind,
    ...(fields.conversationId !== undefined ? { conversationId: fields.conversationId } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(screenId !== undefined ? { screenId } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(entityId !== undefined ? { entityId } : {}),
    ...(params !== undefined ? { params } : {}),
  }
}

export function resolveOmniboxSurfaceContext(
  t: ResolvedTarget,
  activeConversation?: ConversationSummary,
): OmniboxSurfaceContext {
  switch (t.kind) {
    case 'group': return surface('group', {})
    case 'conversation': return surface('conversation', { conversationId: t.conversationId, profileId: activeConversation?.profileId })
    case 'agent': return surface('agent', { profileId: t.profileId, params: { nodeId: t.nodeId, cwd: t.cwd } })
    case 'overview': return surface('overview', { params: t.params })
    case 'screen': return surface('screen', { pluginId: t.pluginId, screenId: t.screenId, params: t.params })
    case 'profiles': return surface('profiles', { profileId: t.profileId, entityId: t.templateId ?? t.profileId, params: { tab: t.tab } })
    case 'models': return surface('models', { entityId: t.providerId, params: { tab: t.tab } })
    case 'skills': return surface('skills', { entityId: t.skillId, params: { nodeId: t.nodeId } })
    case 'nodes': return surface('nodes', { entityId: t.nodeId })
    case 'plugins': {
      const entityId = t.coreOwner ? (t.coreAction ? `${t.coreOwner}/${t.coreAction}` : t.coreOwner) : undefined
      return surface('plugins', { pluginId: t.pluginId, entityId, params: { tab: t.tab } })
    }
  }
}

export function isSurfaceSuggestEligible(s: OmniboxSurfaceContext): boolean {
  return s.kind === 'screen' || s.kind === 'models' || s.kind === 'nodes' || s.kind === 'plugins'
}

export function serializeSurfaceCacheKey(
  s: OmniboxSurfaceContext,
  locale: HelmxLocale,
  conversationId?: number,
): string {
  const sortedParams = s.params !== undefined
    ? Object.entries(s.params).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('&')
    : ''
  return [s.kind, s.pluginId ?? '', s.screenId ?? '', s.profileId ?? '', s.entityId ?? '', String(conversationId ?? s.conversationId ?? ''), sortedParams, locale].join('\0')
}
