/**
 * Pure declarative navigation target syntax codec shared across `@helmx/protocol`,
 * plugins, Web Markdown link resolution, and external channel adapters.
 *
 * Browser-safe: zero `node:*`, zero `typebox`, zero runtime store lookups.
 *
 * Supported explicit-scheme targets:
 * - `screen:<pluginId>/<screenId>[?k1=v1&k2=v2]`
 * - `conversation:<positiveInt>`
 * - `conversation:profile:<profileId>`
 * - `conversation:tag:<tag>`
 * - `agent:<profileId>`
 * - `artifact:<artifactId>`
 */

/** Screen param key: non-empty, limited to letters/digits/dot/underscore/hyphen. */
export const SCREEN_PARAM_KEY_PATTERN = /^[A-Za-z0-9._-]+$/

/** Primary screen param prefix used in canonical Web location hashes (`#/views/...?sp.<k>=<v>`). */
export const PRIMARY_SCREEN_PARAM_PREFIX = 'sp.' as const

const PROTOTYPE_PARAM_KEY_RE = /^(?:__proto__|constructor|prototype)$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const WHITESPACE_RE = /\s/
const POSITIVE_INT_RE = /^\d+$/
const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/** Returns true for prototype-pollution keys refused on plain param objects. */
export function isPrototypeParamKey(key: string): boolean {
  return PROTOTYPE_PARAM_KEY_RE.test(key)
}

/** Encode one URL hash path segment keeping colons readable while encoding slashes. */
export function encodeNavigationSegment(value: string): string {
  return encodeURIComponent(value).replace(/%3A/gi, ':')
}

function parsePositiveSafeInt(raw: string): number | null {
  if (!POSITIVE_INT_RE.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Strictly parses a `k1=v1&k2=v2` query string into Screen params:
 * - keys must match SCREEN_PARAM_KEY_PATTERN (rejecting prototype keys such as
 *   `__proto__` / `constructor` / `prototype`);
 * - values must be non-empty, free of control characters, and valid percent-encoding;
 * - duplicate keys invalidate the whole string (never silently pick one);
 * - empty query string returns `undefined`; invalid syntax returns `null`.
 */
export function parseScreenTargetQuery(rawQuery: string): Record<string, string> | undefined | null {
  if (rawQuery === '') return undefined
  const seen = new Set<string>()
  const params: Record<string, string> = {}
  for (const pair of rawQuery.split('&')) {
    if (pair === '') return null
    const eqIdx = pair.indexOf('=')
    const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx)
    const rawValue = eqIdx === -1 ? '' : pair.slice(eqIdx + 1)
    if (eqIdx === -1 || rawKey === '' || rawValue === '') return null
    if (!SCREEN_PARAM_KEY_PATTERN.test(rawKey) || isPrototypeParamKey(rawKey)) return null
    if (seen.has(rawKey)) return null
    let value: string
    try {
      value = decodeURIComponent(rawValue)
    } catch {
      return null
    }
    if (value === '' || CONTROL_CHAR_RE.test(value)) return null
    seen.add(rawKey)
    params[rawKey] = value
  }
  return Object.keys(params).length === 0 ? undefined : params
}

export type ParsedNavigationTarget =
  | { kind: 'screen'; pluginId: string; screenId: string; params?: Record<string, string> }
  | { kind: 'conversation'; conversationId: number }
  | { kind: 'conversation_profile'; profileId: string }
  | { kind: 'conversation_tag'; tag: string }
  | { kind: 'agent'; profileId: string }
  | { kind: 'artifact'; artifactId: string }

/**
 * Strictly parses an explicit-scheme Helmx navigation target string.
 * Bare words without a recognized scheme (e.g. `overview`, `profiles`) return `null`
 * so Markdown link resolution never collides with workspace filenames.
 */
export function parseNavigationTarget(raw: string | undefined): ParsedNavigationTarget | null {
  if (typeof raw !== 'string') return null
  if (CONTROL_CHAR_RE.test(raw)) return null
  const target = raw.trim()
  if (target === '') return null

  if (target.startsWith('screen:')) {
    const rest = target.slice('screen:'.length)
    if (rest === '' || WHITESPACE_RE.test(rest)) return null
    const queryIdx = rest.indexOf('?')
    const pathPart = queryIdx === -1 ? rest : rest.slice(0, queryIdx)
    const slashIdx = pathPart.lastIndexOf('/')
    if (slashIdx <= 0 || slashIdx === pathPart.length - 1) return null
    const pluginId = pathPart.slice(0, slashIdx)
    const screenId = pathPart.slice(slashIdx + 1)
    if (pluginId === '' || screenId === '') return null
    const params = queryIdx === -1 ? undefined : parseScreenTargetQuery(rest.slice(queryIdx + 1))
    if (params === null) return null
    return {
      kind: 'screen',
      pluginId,
      screenId,
      ...(params === undefined ? {} : { params }),
    }
  }

  if (target.startsWith('conversation:profile:')) {
    const profileId = target.slice('conversation:profile:'.length)
    if (profileId === '' || WHITESPACE_RE.test(profileId) || profileId.includes('/')) return null
    return { kind: 'conversation_profile', profileId }
  }

  if (target.startsWith('conversation:tag:')) {
    const tag = target.slice('conversation:tag:'.length)
    if (tag === '' || WHITESPACE_RE.test(tag)) return null
    return { kind: 'conversation_tag', tag }
  }

  if (target.startsWith('conversation:')) {
    const conversationId = parsePositiveSafeInt(target.slice('conversation:'.length))
    return conversationId === null ? null : { kind: 'conversation', conversationId }
  }

  if (target.startsWith('agent:')) {
    const profileId = target.slice('agent:'.length)
    if (profileId === '' || WHITESPACE_RE.test(profileId) || profileId.includes('/')) return null
    return { kind: 'agent', profileId }
  }

  if (target.startsWith('artifact:')) {
    const artifactId = target.slice('artifact:'.length)
    return ARTIFACT_ID_RE.test(artifactId) ? { kind: 'artifact', artifactId } : null
  }

  return null
}

/**
 * Formats a statically addressable navigation target into its canonical Web
 * location hash (`#/views/...?sp.<k>=<v>`, `#/c/<id>`, `#/a/<profileId>`).
 * Returns `null` for dynamic selectors (`conversation:profile:*`, `conversation:tag:*`)
 * or overlay-only targets (`artifact:*`) that have no standalone primary hash path.
 */
export function formatNavigationTargetHash(
  target: ParsedNavigationTarget | string,
): string | null {
  const parsed = typeof target === 'string' ? parseNavigationTarget(target) : target
  if (parsed === null) return null

  if (parsed.kind === 'conversation') {
    return `#/c/${parsed.conversationId}`
  }

  if (parsed.kind === 'agent') {
    return `#/a/${encodeNavigationSegment(parsed.profileId)}`
  }

  if (parsed.kind === 'screen') {
    const base = `#/views/${encodeNavigationSegment(parsed.pluginId)}/${encodeNavigationSegment(parsed.screenId)}`
    if (parsed.params === undefined) return base
    const pairs = Object.keys(parsed.params)
      .filter((key) => SCREEN_PARAM_KEY_PATTERN.test(key) && !isPrototypeParamKey(key) && parsed.params![key] !== '')
      .sort()
      .map((key) => [`${PRIMARY_SCREEN_PARAM_PREFIX}${key}`, parsed.params![key]!] as [string, string])
    if (pairs.length === 0) return base
    return `${base}?${new URLSearchParams(pairs).toString()}`
  }

  return null
}
