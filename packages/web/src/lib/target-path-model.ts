/**
 * Canonical target path codec — the single grammar shared by:
 * - the address-bar hash (`url-hash-model.ts`: primary path, `right=` frames,
 *   `WorkspaceScene` target tokens), and
 * - declarative navigation target strings (`types.ts` `resolveTargetString`:
 *   `plugins:core/<owner>`, `profiles:templates/<id>`, `models:defaults`, ...),
 *   which map their center prefix onto the same `settings/<center>[/<sub>]` path.
 *
 * Zero React/DOM dependencies. Leaf module: only the `ResolvedTarget` type is
 * imported from `./types.js` so neither consumer forms an import cycle.
 *
 * Path tree:
 * - `c/<id>`                                                     conversation
 * - `a/<profileId>`                                              agent standby page
 * - `overview`                                                   conversation overview
 * - `views/<pluginId>/<screenId>`                                plugin full-screen view
 * - `settings/profiles[/<profileId>|/templates[/<templateId>]]`  profile center (templates is the reserved segment = global templates tab)
 * - `settings/models[/<providerId>|/defaults|/<providerId>/defaults]` model center (defaults is the reserved segment = global-default tab)
 * - `settings/skills[/<skillId>]`                                skill center
 * - `settings/nodes[/<nodeId>]`                                  node center
 * - `settings/plugins[/<pluginId>|/core[/<coreOwner>[/<coreAction>]]]` plugin center (core is the reserved segment = kernel core capabilities tab)
 *
 * Query strings, env params (`node`/`cwd`), `sp.*` params and modal frames are
 * NOT part of this codec; they stay in `url-hash-model.ts`.
 */
import type { ResolvedTarget } from './types.js'

/** Path segments keep only colons readable; slashes inside a segment must be encoded so they never confuse target separators. */
export const encodeSegment = (value: string): string =>
  encodeURIComponent(value).replace(/%3A/gi, ':')

/** Decode one path/param segment; empty strings and invalid percent sequences are defensively invalid (null). */
export const decodeSegment = (value: string): string | null => {
  try {
    const decoded = decodeURIComponent(value)
    return decoded === '' ? null : decoded
  } catch {
    return null
  }
}

/** Accept decimal positive integers only (no spaces, decimals, scientific notation) — never NaN or 0/negative ids (conversation ids, line numbers, `conv` params). */
export const parsePositiveInt = (raw: string): number | null => {
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Parse one canonical target path (shared by the hash primary path, the path
 * part of a `right=` split value, and declarative center targets). Split
 * hierarchy by bare slashes first, then decode each segment — an encoded slash
 * inside a segment (%2F) never breaks the hierarchy; extra levels / empty
 * segments / invalid encodings invalidate the whole target (null), never
 * silently taking a prefix.
 */
export function parseTargetValue(raw: string): ResolvedTarget | null {
  if (raw.startsWith('c/')) {
    const conversationId = parsePositiveInt(raw.slice(2))
    return conversationId === null ? null : { kind: 'conversation', conversationId }
  }
  if (raw.startsWith('a/')) {
    const rest = raw.slice(2)
    // An encoded profileId contains no bare slash; extra slashes are invalid, never silently taking a prefix.
    if (rest === '' || rest.includes('/')) return null
    const profileId = decodeSegment(rest)
    if (profileId === null) return null
    return { kind: 'agent', profileId }
  }
  if (raw === 'overview') {
    return { kind: 'overview' }
  }
  if (raw.startsWith('views/')) {
    const rest = raw.slice('views/'.length)
    const slashIdx = rest.indexOf('/')
    if (slashIdx <= 0 || slashIdx === rest.length - 1 || rest.indexOf('/', slashIdx + 1) !== -1) return null
    const pluginId = decodeSegment(rest.slice(0, slashIdx))
    const screenId = decodeSegment(rest.slice(slashIdx + 1))
    if (pluginId === null || screenId === null) return null
    return { kind: 'screen', pluginId, screenId }
  }
  if (raw.startsWith('settings/')) {
    const rest = raw.slice('settings/'.length)
    if (rest === '') return null
    const slashIdx = rest.indexOf('/')
    const center = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
    if (slashIdx === -1) {
      // Center list page (no sub-item)
      if (center === 'profiles') return { kind: 'profiles' }
      if (center === 'models') return { kind: 'models' }
      if (center === 'skills') return { kind: 'skills' }
      if (center === 'nodes') return { kind: 'nodes' }
      if (center === 'plugins') return { kind: 'plugins' }
      return null
    }
    const sub = rest.slice(slashIdx + 1)
    if (center === 'models') return parseModelsSubTarget(sub)
    if (center === 'plugins') return parsePluginsSubTarget(sub)
    if (center === 'profiles') return parseProfilesSubTarget(sub)
    // Single-sub-item centers: exactly one path segment
    if (sub === '' || sub.includes('/')) return null
    const subId = decodeSegment(sub)
    if (subId === null) return null
    if (center === 'skills') return { kind: 'skills', skillId: subId }
    if (center === 'nodes') return { kind: 'nodes', nodeId: subId }
    return null
  }
  return null
}

/**
 * Parse the profiles center sub-path:
 * - `templates` -> `{ kind: 'profiles', tab: 'templates' }`
 * - `templates/<templateId>` -> `{ kind: 'profiles', tab: 'templates', templateId }`
 * - `<profileId>` (non-'templates', single segment) -> `{ kind: 'profiles', profileId }`
 * `templates` is a reserved segment (global templates tab) and is never treated as a profileId.
 */
function parseProfilesSubTarget(sub: string): ResolvedTarget | null {
  if (sub === '') return null
  const slashIdx = sub.indexOf('/')
  const first = slashIdx === -1 ? sub : sub.slice(0, slashIdx)
  if (first === '') return null
  if (first === 'templates') {
    if (slashIdx === -1) return { kind: 'profiles', tab: 'templates' }
    const rest = sub.slice(slashIdx + 1)
    if (rest === '' || rest.includes('/')) return null
    const templateId = decodeSegment(rest)
    return templateId === null ? null : { kind: 'profiles', tab: 'templates', templateId }
  }
  if (slashIdx !== -1) return null
  const profileId = decodeSegment(first)
  return profileId === null ? null : { kind: 'profiles', profileId }
}

/**
 * Parse the plugins center sub-path:
 * - `core` -> `{ kind: 'plugins', tab: 'core' }`
 * - `core/<coreOwner>` -> `{ kind: 'plugins', tab: 'core', coreOwner }`
 * - `core/<coreOwner>/<coreAction>` -> `{ kind: 'plugins', tab: 'core', coreOwner, coreAction }`
 * - `<pluginId>` (non-'core', single segment) -> `{ kind: 'plugins', pluginId }`
 * `core` is a reserved segment (kernel capabilities tab) and is never treated as a pluginId.
 */
function parsePluginsSubTarget(sub: string): ResolvedTarget | null {
  if (sub === '') return null
  const slashIdx = sub.indexOf('/')
  const first = slashIdx === -1 ? sub : sub.slice(0, slashIdx)
  if (first === '') return null
  if (first === 'core') {
    if (slashIdx === -1) return { kind: 'plugins', tab: 'core' }
    const rest = sub.slice(slashIdx + 1)
    if (rest === '') return null
    const actionSlashIdx = rest.indexOf('/')
    if (actionSlashIdx === -1) {
      const coreOwner = decodeSegment(rest)
      return coreOwner === null ? null : { kind: 'plugins', tab: 'core', coreOwner }
    }
    const ownerSeg = rest.slice(0, actionSlashIdx)
    const actionSeg = rest.slice(actionSlashIdx + 1)
    if (ownerSeg === '' || actionSeg === '' || actionSeg.includes('/')) return null
    const coreOwner = decodeSegment(ownerSeg)
    const coreAction = decodeSegment(actionSeg)
    if (coreOwner === null || coreAction === null) return null
    return { kind: 'plugins', tab: 'core', coreOwner, coreAction }
  }
  if (slashIdx !== -1) return null
  const pluginId = decodeSegment(first)
  return pluginId === null ? null : { kind: 'plugins', pluginId }
}

/**
 * Parse the models center sub-path: `defaults` | `<providerId>` | `<providerId>/defaults`.
 * `defaults` is a reserved segment (global-default tab, continuing the old
 * virtual-card semantics) and is never treated as a providerId;
 * `<providerId>/defaults` expresses "provider drawer + global-default tab"
 * (keeping the current tab when a provider opens in the split).
 */
function parseModelsSubTarget(sub: string): ResolvedTarget | null {
  const slashIdx = sub.indexOf('/')
  const first = slashIdx === -1 ? sub : sub.slice(0, slashIdx)
  if (first === '') return null
  if (first === 'defaults') {
    return slashIdx === -1 ? { kind: 'models', tab: 'defaults' } : null
  }
  const providerId = decodeSegment(first)
  if (providerId === null) return null
  if (slashIdx === -1) return { kind: 'models', providerId }
  if (sub.slice(slashIdx + 1) !== 'defaults') return null
  return { kind: 'models', providerId, tab: 'defaults' }
}

export function formatTargetValue(target: ResolvedTarget): string {
  if (target.kind === 'conversation') return `c/${target.conversationId}`
  if (target.kind === 'agent') return `a/${encodeSegment(target.profileId)}`
  if (target.kind === 'overview') return 'overview'
  if (target.kind === 'screen') return `views/${encodeSegment(target.pluginId)}/${encodeSegment(target.screenId)}`
  if (target.kind === 'plugins') {
    if (target.tab === 'core' || (target.coreOwner !== undefined && target.coreOwner !== '')) {
      const parts = ['settings/plugins/core']
      if (target.coreOwner !== undefined && target.coreOwner !== '') {
        parts.push(encodeSegment(target.coreOwner))
        if (target.coreAction !== undefined && target.coreAction !== '') {
          parts.push(encodeSegment(target.coreAction))
        }
      }
      return parts.join('/')
    }
    // `core` is a reserved segment, never serialized as a pluginId (plugins is the default tab and is not serialized)
    return target.pluginId === undefined || target.pluginId === '' || target.pluginId === 'core'
      ? 'settings/plugins'
      : `settings/plugins/${encodeSegment(target.pluginId)}`
  }
  if (target.kind === 'profiles') {
    if (target.tab === 'templates' || (target.templateId !== undefined && target.templateId !== '')) {
      return target.templateId !== undefined && target.templateId !== ''
        ? `settings/profiles/templates/${encodeSegment(target.templateId)}`
        : 'settings/profiles/templates'
    }
    return target.profileId === undefined || target.profileId === '' || target.profileId === 'templates'
      ? 'settings/profiles'
      : `settings/profiles/${encodeSegment(target.profileId)}`
  }
  if (target.kind === 'skills') {
    return target.skillId === undefined || target.skillId === '' ? 'settings/skills' : `settings/skills/${encodeSegment(target.skillId)}`
  }
  if (target.kind === 'nodes') {
    return target.nodeId === undefined || target.nodeId === '' ? 'settings/nodes' : `settings/nodes/${encodeSegment(target.nodeId)}`
  }
  if (target.kind === 'models') {
    const parts = ['settings/models']
    // `defaults` is a reserved segment, never serialized as a providerId (providers is the default tab and is not serialized)
    if (target.providerId !== undefined && target.providerId !== '' && target.providerId !== 'defaults') {
      parts.push(encodeSegment(target.providerId))
    }
    if (target.tab === 'defaults') parts.push('defaults')
    return parts.join('/')
  }
  return ''
}
