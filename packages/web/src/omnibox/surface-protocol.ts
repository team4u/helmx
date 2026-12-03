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

const MAX_SURFACE_ID_LENGTH = 128
const MAX_SURFACE_ENTITY_ID_LENGTH = 256
const MAX_SURFACE_PARAM_KEYS = 8
const MAX_SURFACE_PARAM_KEY_LENGTH = 128
const MAX_SURFACE_PARAM_VALUE_LENGTH = 128
const MAX_SURFACE_PARAMS_RAW_LENGTH = 4096
// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/

/**
 * Sanitizes a single-line surface identifier field (`pluginId`, `screenId`, `profileId`, `entityId`)
 * to match kernel `parseOmniboxSurfaceContext` boundaries so crafted URL hashes never trigger HTTP 400.
 */
export function sanitizeSurfaceField(
  raw: string | undefined,
  maxLength: number,
): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    SINGLE_LINE_CONTROL_RE.test(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

/**
 * Sanitizes route/surface params to match the kernel `parseSurfaceParams` contract
 * (plain single-line string->string map, max 8 keys, max 128 chars per key/value,
 * serialized JSON <= 4096 chars, zero control chars, zero prototype keys).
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
      trimmedKey.length > MAX_SURFACE_PARAM_KEY_LENGTH ||
      trimmedVal.length > MAX_SURFACE_PARAM_VALUE_LENGTH ||
      SINGLE_LINE_CONTROL_RE.test(trimmedKey) ||
      SINGLE_LINE_CONTROL_RE.test(trimmedVal) ||
      isPrototypeParamKey(trimmedKey)
    ) {
      continue
    }
    const candidate = { ...out, [trimmedKey]: trimmedVal }
    if (JSON.stringify(candidate).length > MAX_SURFACE_PARAMS_RAW_LENGTH) {
      break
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
    case 'conversation': {
      const profileId = sanitizeSurfaceField(activeConversation?.profileId, MAX_SURFACE_ID_LENGTH)
      return {
        kind: 'conversation',
        conversationId: activeTarget.conversationId,
        ...(profileId !== undefined ? { profileId } : {}),
      }
    }
    case 'agent': {
      const profileId = sanitizeSurfaceField(activeTarget.profileId, MAX_SURFACE_ID_LENGTH)
      const params = sanitizeSurfaceParams({
        nodeId: activeTarget.nodeId,
        cwd: activeTarget.cwd,
      })
      return {
        kind: 'agent',
        ...(profileId !== undefined ? { profileId } : {}),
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
      const pluginId = sanitizeSurfaceField(activeTarget.pluginId, MAX_SURFACE_ID_LENGTH)
      const screenId = sanitizeSurfaceField(activeTarget.screenId, MAX_SURFACE_ENTITY_ID_LENGTH)
      const params = sanitizeSurfaceParams(activeTarget.params)
      return {
        kind: 'screen',
        ...(pluginId !== undefined ? { pluginId } : {}),
        ...(screenId !== undefined ? { screenId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'profiles': {
      const profileId = sanitizeSurfaceField(activeTarget.profileId, MAX_SURFACE_ID_LENGTH)
      const entityId = sanitizeSurfaceField(
        activeTarget.templateId ?? activeTarget.profileId,
        MAX_SURFACE_ENTITY_ID_LENGTH,
      )
      const params = sanitizeSurfaceParams({ tab: activeTarget.tab })
      return {
        kind: 'profiles',
        ...(profileId !== undefined ? { profileId } : {}),
        ...(entityId !== undefined ? { entityId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'models': {
      const entityId = sanitizeSurfaceField(activeTarget.providerId, MAX_SURFACE_ENTITY_ID_LENGTH)
      const params = sanitizeSurfaceParams({ tab: activeTarget.tab })
      return {
        kind: 'models',
        ...(entityId !== undefined ? { entityId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'skills': {
      const entityId = sanitizeSurfaceField(activeTarget.skillId, MAX_SURFACE_ENTITY_ID_LENGTH)
      const params = sanitizeSurfaceParams({ nodeId: activeTarget.nodeId })
      return {
        kind: 'skills',
        ...(entityId !== undefined ? { entityId } : {}),
        ...(params !== undefined ? { params } : {}),
      }
    }
    case 'nodes': {
      const entityId = sanitizeSurfaceField(activeTarget.nodeId, MAX_SURFACE_ENTITY_ID_LENGTH)
      return {
        kind: 'nodes',
        ...(entityId !== undefined ? { entityId } : {}),
      }
    }
    case 'plugins': {
      const pluginId = sanitizeSurfaceField(activeTarget.pluginId, MAX_SURFACE_ID_LENGTH)
      const rawEntityId = activeTarget.coreOwner
        ? activeTarget.coreAction
          ? `${activeTarget.coreOwner}/${activeTarget.coreAction}`
          : activeTarget.coreOwner
        : undefined
      const entityId = sanitizeSurfaceField(rawEntityId, MAX_SURFACE_ENTITY_ID_LENGTH)
      const params = sanitizeSurfaceParams({ tab: activeTarget.tab })
      return {
        kind: 'plugins',
        ...(pluginId !== undefined ? { pluginId } : {}),
        ...(entityId !== undefined ? { entityId } : {}),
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
