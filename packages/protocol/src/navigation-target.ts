/** Pure explicit-scheme navigation target parser and canonical Web hash formatter (browser-safe). */
export const SCREEN_PARAM_KEY_PATTERN = /^[A-Za-z0-9._-]+$/
export const PRIMARY_SCREEN_PARAM_PREFIX = 'sp.' as const
/**
 * Query key of the conversation entry anchor: `conversation:<id>?entry=<entryId>` deep-links one timeline entry
 * (`#/c/<id>?entry=<entryId>`), e.g. a note citing the message it was captured from.
 */
export const CONVERSATION_ENTRY_QUERY_KEY = 'entry' as const

const PROTOTYPE_PARAM_KEY_RE = /^(?:__proto__|constructor|prototype)$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const WHITESPACE_RE = /\s/
const POSITIVE_INT_RE = /^\d+$/
const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export const isPrototypeParamKey = (key: string): boolean => PROTOTYPE_PARAM_KEY_RE.test(key)
export const encodeNavigationSegment = (value: string): string => encodeURIComponent(value).replace(/%3A/gi, ':')

export function parsePositiveSafeInt(raw: string): number | null {
  if (!POSITIVE_INT_RE.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/** Stored keys and exact ID searches require canonical decimal spelling. URL segments may have leading zeros. */
export function parseCanonicalId(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.startsWith('0')) return undefined
  return parsePositiveSafeInt(raw) ?? undefined
}

/** Strictly parse `k1=v1&k2=v2` query string (`undefined` when empty, `null` when invalid). */
export function parseScreenTargetQuery(rawQuery: string): Record<string, string> | undefined | null {
  if (rawQuery === '') return undefined
  const seen = new Set<string>()
  const params: Record<string, string> = {}
  for (const pair of rawQuery.split('&')) {
    const eqIdx = pair.indexOf('=')
    if (eqIdx <= 0 || eqIdx === pair.length - 1) return null
    const rawKey = pair.slice(0, eqIdx)
    const rawValue = pair.slice(eqIdx + 1)
    if (!SCREEN_PARAM_KEY_PATTERN.test(rawKey) || isPrototypeParamKey(rawKey) || seen.has(rawKey)) return null
    let value: string
    try { value = decodeURIComponent(rawValue) } catch { return null }
    if (value === '' || CONTROL_CHAR_RE.test(value)) return null
    seen.add(rawKey)
    params[rawKey] = value
  }
  return Object.keys(params).length === 0 ? undefined : params
}

/**
 * Strictly parse the single optional `entry=<id>` conversation anchor query
 * (`undefined` when absent, `null` for any other key, duplicate key or non-positive-integer value).
 */
function parseConversationEntryQuery(rawQuery: string): number | undefined | null {
  if (rawQuery === '') return undefined
  const eqIdx = rawQuery.indexOf('=')
  if (eqIdx !== CONVERSATION_ENTRY_QUERY_KEY.length || rawQuery.slice(0, eqIdx) !== CONVERSATION_ENTRY_QUERY_KEY) return null
  const entryId = parsePositiveSafeInt(rawQuery.slice(eqIdx + 1))
  return entryId === null ? null : entryId
}

const isPositiveSafeInt = (value: number): boolean => Number.isSafeInteger(value) && value > 0

export type ParsedNavigationTarget =
  | { kind: 'screen'; pluginId: string; screenId: string; params?: Record<string, string> }
  | { kind: 'conversation'; conversationId: number; entryId?: number }
  | { kind: 'conversation_profile'; profileId: string }
  | { kind: 'conversation_tag'; tag: string }
  | { kind: 'agent'; profileId: string }
  | { kind: 'artifact'; artifactId: string }

/** Strictly parse an explicit-scheme Helmx navigation target (`screen:`, `conversation:`, `agent:`, `artifact:`). */
export function parseNavigationTarget(raw: string | undefined): ParsedNavigationTarget | null {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null
  const target = raw.trim()
  if (target === '') return null

  if (target.startsWith('screen:')) {
    const rest = target.slice(7)
    if (rest === '' || WHITESPACE_RE.test(rest)) return null
    const qIdx = rest.indexOf('?')
    const pathPart = qIdx === -1 ? rest : rest.slice(0, qIdx)
    const slashIdx = pathPart.lastIndexOf('/')
    if (slashIdx <= 0 || slashIdx === pathPart.length - 1) return null
    const params = qIdx === -1 ? undefined : parseScreenTargetQuery(rest.slice(qIdx + 1))
    if (params === null) return null
    return { kind: 'screen', pluginId: pathPart.slice(0, slashIdx), screenId: pathPart.slice(slashIdx + 1), ...(params ? { params } : {}) }
  }
  if (target.startsWith('conversation:profile:')) {
    const profileId = target.slice(21)
    return profileId && !WHITESPACE_RE.test(profileId) && !profileId.includes('/') ? { kind: 'conversation_profile', profileId } : null
  }
  if (target.startsWith('conversation:tag:')) {
    const tag = target.slice(17)
    return tag && !WHITESPACE_RE.test(tag) ? { kind: 'conversation_tag', tag } : null
  }
  if (target.startsWith('conversation:')) {
    const rest = target.slice(13)
    const qIdx = rest.indexOf('?')
    const conversationId = parsePositiveSafeInt(qIdx === -1 ? rest : rest.slice(0, qIdx))
    if (conversationId === null) return null
    const entryId = qIdx === -1 ? undefined : parseConversationEntryQuery(rest.slice(qIdx + 1))
    return entryId === null ? null : { kind: 'conversation', conversationId, ...(entryId !== undefined ? { entryId } : {}) }
  }
  if (target.startsWith('agent:')) {
    const profileId = target.slice(6)
    return profileId && !WHITESPACE_RE.test(profileId) && !profileId.includes('/') ? { kind: 'agent', profileId } : null
  }
  if (target.startsWith('artifact:')) {
    const artifactId = target.slice(9)
    return ARTIFACT_ID_RE.test(artifactId) ? { kind: 'artifact', artifactId } : null
  }
  return null
}

/** Format a statically addressable navigation target into its canonical Web location hash. */
export function formatNavigationTargetHash(target: ParsedNavigationTarget | string): string | null {
  const parsed = typeof target === 'string' ? parseNavigationTarget(target) : target
  if (!parsed) return null
  if (parsed.kind === 'conversation') {
    if (parsed.entryId === undefined) return `#/c/${parsed.conversationId}`
    return isPositiveSafeInt(parsed.entryId) ? `#/c/${parsed.conversationId}?${CONVERSATION_ENTRY_QUERY_KEY}=${parsed.entryId}` : null
  }
  if (parsed.kind === 'agent') return `#/a/${encodeNavigationSegment(parsed.profileId)}`
  if (parsed.kind === 'screen') {
    const base = `#/views/${encodeNavigationSegment(parsed.pluginId)}/${encodeNavigationSegment(parsed.screenId)}`
    if (!parsed.params) return base
    const pairs = Object.keys(parsed.params)
      .filter((k) => SCREEN_PARAM_KEY_PATTERN.test(k) && !isPrototypeParamKey(k) && parsed.params![k] !== '')
      .sort()
      .map((k) => [`${PRIMARY_SCREEN_PARAM_PREFIX}${k}`, parsed.params![k]!] as [string, string])
    return pairs.length === 0 ? base : `${base}?${new URLSearchParams(pairs).toString()}`
  }
  return null
}
