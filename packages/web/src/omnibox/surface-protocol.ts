/**
 * Web-side Omnibox surface context derivation, param sanitization, suggest
 * eligibility gating, and SWR cache-key helpers.
 *
 * All wire/protocol contracts (`OmniboxSurfaceContext`, `OmniboxSurfaceKind`,
 * `OmniboxContextMatch`, `OmniboxPluginHit`, `OmniboxSuggestResponse`, `CommandSpec`)
 * are imported directly from `@helmx/protocol/browser`.
 */
import type {
  ConversationSummary,
  HelmxLocale,
  OmniboxSurfaceContext,
} from '@helmx/protocol/browser'
import { isPrototypeParamKey, type ResolvedTarget } from '../lib/types.js'

const MAX_SURFACE_PARAM_KEYS = 8
const MAX_SURFACE_PARAM_LEN = 128

/**
 * Sanitizes route/surface params to match the kernel boundary contract
 * (plain string->string map, max 8 keys, max 128 chars per key/value, zero prototype keys).
 */
export function sanitizeSurfaceParams(
  raw: Record<string, string | undefined> | undefined,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, val] of Object.entries(raw)) {
    if (count >= MAX_SURFACE_PARAM_KEYS) break
    if (typeof val !== 'string') continue
    const trimmedKey = key.trim()
    const trimmedVal = val.trim()
    if (
      trimmedKey === '' ||
      trimmedVal === '' ||
      trimmedKey.length > MAX_SURFACE_PARAM_LEN ||
      trimmedVal.length > MAX_SURFACE_PARAM_LEN ||
      isPrototypeParamKey(trimmedKey)
    ) {
      continue
    }
    out[trimmedKey] = trimmedVal
    count += 1
  }
  return count > 0 ? out : undefined
}

/**
 * Derives the structured `OmniboxSurfaceContext` from the currently focused host target
 * and active conversation summary. Pure, deterministic, zero DOM/store dependencies.
 */
export function resolveOmniboxSurfaceContext(
  activeTarget: ResolvedTarget,
  activeConversation?: ConversationSummary,
): OmniboxSurfaceContext {
  switch (activeTarget.kind) {
    case 'conversation':
      return {
        kind: 'conversation',
        conversationId: activeTarget.conversationId,
        ...(activeConversation?.profileId ? { profileId: activeConversation.profileId } : {}),
      }
    case 'agent': {
      const params = sanitizeSurfaceParams({
        nodeId: activeTarget.nodeId,
        cwd: activeTarget.cwd,
      })
      return {
        kind: 'agent',
        profileId: activeTarget.profileId,
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'overview': {
      const params = sanitizeSurfaceParams(activeTarget.params)
      return {
        kind: 'overview',
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'screen': {
      const params = sanitizeSurfaceParams(activeTarget.params)
      return {
        kind: 'screen',
        pluginId: activeTarget.pluginId,
        screenId: activeTarget.screenId,
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'profiles': {
      const params = sanitizeSurfaceParams({ tab: activeTarget.tab })
      const entityId = activeTarget.templateId ?? activeTarget.profileId
      return {
        kind: 'profiles',
        ...(activeTarget.profileId ? { profileId: activeTarget.profileId } : {}),
        ...(entityId ? { entityId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'models': {
      const params = sanitizeSurfaceParams({ tab: activeTarget.tab })
      return {
        kind: 'models',
        ...(activeTarget.providerId ? { entityId: activeTarget.providerId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'skills': {
      const params = sanitizeSurfaceParams({ nodeId: activeTarget.nodeId })
      return {
        kind: 'skills',
        ...(activeTarget.skillId ? { entityId: activeTarget.skillId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'nodes':
      return {
        kind: 'nodes',
        ...(activeTarget.nodeId ? { entityId: activeTarget.nodeId } : {}),
      }
    case 'plugins': {
      const params = sanitizeSurfaceParams({ tab: activeTarget.tab })
      const entityId = activeTarget.coreOwner
        ? activeTarget.coreAction
          ? `${activeTarget.coreOwner}/${activeTarget.coreAction}`
          : activeTarget.coreOwner
        : undefined
      return {
        kind: 'plugins',
        ...(activeTarget.pluginId ? { pluginId: activeTarget.pluginId } : {}),
        ...(entityId ? { entityId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
  }
}

/**
 * Surfaces eligible for 0ms empty-state backend `/api/omnibox/suggest` calls
 * (surfaces where backend `helmx.search` providers can carry primary/domain affinity).
 */
export function isSurfaceSuggestEligible(surface: OmniboxSurfaceContext): boolean {
  return (
    surface.kind === 'screen' ||
    surface.kind === 'models' ||
    surface.kind === 'nodes' ||
    surface.kind === 'plugins'
  )
}

/** Deterministic cache key for bounded in-memory SWR suggest caching. */
export function serializeSurfaceCacheKey(
  surface: OmniboxSurfaceContext,
  locale: HelmxLocale,
  conversationId?: number,
): string {
  const sortedParams =
    surface.params !== undefined
      ? Object.entries(surface.params)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join('&')
      : ''
  return [
    surface.kind,
    surface.pluginId ?? '',
    surface.screenId ?? '',
    surface.profileId ?? '',
    surface.entityId ?? '',
    String(conversationId ?? surface.conversationId ?? ''),
    sortedParams,
    locale,
  ].join('\0')
}
