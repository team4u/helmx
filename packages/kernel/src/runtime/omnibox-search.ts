/**
 * Global Omnibox async search & empty-state suggestion aggregation above ConversationService + PluginHost.
 * Runs FTS5 search and active `helmx.search` providers in parallel with timeout isolation,
 * runtime shape validation, surface affinity, result caps, SecretStash redaction, and partial-failure reporting.
 */
import {
  FORBIDDEN_JSON_KEY_SET,
  HELMX_SEARCH_CAPABILITY_ID,
  OMNIBOX_MAX_QUERY_LIMIT,
  OMNIBOX_SURFACE_KINDS,
  PLUGIN_SEARCH_ITEM_KINDS,
  HelmxError,
  compareCodeUnit,
  definePlainJsonProperty,
  isOmniboxSurfaceKind,
  isPlainObject,
  parseNonEmptyLocalizedText,
  parseOmniboxSurfaceParams,
  redactJsonValue,
  type LocalizedText,
  type MaybePromise,
  type OmniboxContextMatch,
  type OmniboxPluginHit,
  type OmniboxSearchQuery,
  type OmniboxSearchResponse,
  type OmniboxSuggestQuery,
  type OmniboxSuggestResponse,
  type OmniboxSurfaceContext,
  type PluginSearchItem,
  type PluginSearchItemActionConfirm,
  type PluginSearchItemActionSecondaryAction,
  type PluginSearchItemKind,
  type PluginSearchItemSecondaryAction,
  type PluginSearchProvider,
  type PluginSearchQuery,
  type PluginSearchSuggestQuery,
  type ProvidedCapability,
  type SearchHit,
} from '@helmx/protocol'
import { pickDefined } from '../shared/json.js'
import type { PluginHost } from '../plugins/index.js'
import type { ConversationService } from './conversation-service.js'
import { DEFAULT_SEARCH_LIMIT, type SearchOptions } from './fts-search.js'

export { parseOmniboxSurfaceParams as parseSurfaceParams } from '@helmx/protocol'

export const OMNIBOX_DEFAULT_LIMIT = DEFAULT_SEARCH_LIMIT
export const OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN = 8
export const OMNIBOX_PRIMARY_PROVIDER_LIMIT = 12
export const OMNIBOX_CONTEXT_ONLY_DEFAULT_LIMIT = 16
export const OMNIBOX_MAX_ITEMS_PER_PLUGIN = 50
export const OMNIBOX_DEFAULT_PROVIDER_TIMEOUT_MS = 200

const OMNIBOX_CURRENT_CONVERSATION_FTS_LIMIT = 4
const MAX_SEARCH_PER_CONVERSATION = 20
const MAX_ITEM_ID_LENGTH = 256
const MAX_TARGET_LENGTH = 512
const MAX_ICON_LENGTH = 64
const MAX_FOCUS_ANCHOR_LENGTH = 256
const MAX_ACTION_ID_LENGTH = 128
const MAX_ACTION_INPUT_DEPTH = 4
const MAX_ACTION_INPUT_KEYS = 32
const MAX_ACTION_INPUT_KEY_LENGTH = 128
const MAX_ACTION_INPUT_ARRAY_LENGTH = 32
const MAX_ACTION_INPUT_STRING_LENGTH = 1024
const MAX_ACTION_INPUT_JSON_BYTES = 4096
const MAX_BREADCRUMB_SEGMENTS = 8
const MAX_RAW_ITEMS_INSPECTED_PER_PROVIDER = 256
const MAX_SURFACE_ID_LENGTH = 128
const MAX_SURFACE_ENTITY_ID_LENGTH = 256
const SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/
const VALID_KINDS: ReadonlySet<string> = new Set(PLUGIN_SEARCH_ITEM_KINDS)
const BAD_HIT = Symbol('bad_omnibox_hit')

export interface OmniboxSuggestDeps {
  readonly plugins: Pick<PluginHost, 'consumeCapability'>
}

export interface OmniboxSearchDeps extends OmniboxSuggestDeps {
  readonly conversations: Pick<ConversationService, 'search'>
}

export interface OmniboxSearchOptions {
  readonly signal?: AbortSignal
  readonly redact?: (text: string) => string
  readonly providerTimeoutMs?: number
  /** HTTP reports malformed surfaceParams before UTF-16 limits on surface IDs. */
  readonly surfaceParamsFirst?: boolean
}

export interface OmniboxSurfaceQueryFields {
  readonly surface?: unknown
  readonly conversationId?: unknown
  readonly pluginId?: unknown
  readonly screenId?: unknown
  readonly profileId?: unknown
  readonly entityId?: unknown
  readonly surfaceParams?: unknown
}

const identityRedact = (text: string): string => text
function failVal(message: string, details?: Record<string, unknown>): never {
  throw new HelmxError('validation_error', message, 400, details)
}

function parseBoundedSingleLine(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= maxLength && !SINGLE_LINE_CONTROL_RE.test(trimmed)
    ? trimmed
    : undefined
}

function parseStrictSurfaceField(field: string, value: unknown, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    value !== value.trim() ||
    SINGLE_LINE_CONTROL_RE.test(value)
  ) {
    failVal(`${field} must be a trimmed non-empty single-line string (max ${maxLength} chars)`, { field })
  }
  return value
}

type SurfaceContextOptions = Pick<OmniboxSearchOptions, 'surfaceParamsFirst'> & { required?: boolean }

export function parseOmniboxSurfaceContext(input: OmniboxSurfaceQueryFields, opts: SurfaceContextOptions & { required: true }): OmniboxSurfaceContext
export function parseOmniboxSurfaceContext(input: OmniboxSurfaceQueryFields, opts?: SurfaceContextOptions): OmniboxSurfaceContext | undefined
export function parseOmniboxSurfaceContext(
  input: OmniboxSurfaceQueryFields,
  opts?: SurfaceContextOptions,
): OmniboxSurfaceContext | undefined {
  const readParams = () => input.surfaceParams !== undefined ? parseOmniboxSurfaceParams(input.surfaceParams as string) : undefined
  const earlyParams = opts?.surfaceParamsFirst ? readParams() : undefined
  let conversationId: number | undefined
  if (input.conversationId !== undefined) {
    if (typeof input.conversationId !== 'number' || !Number.isSafeInteger(input.conversationId) || input.conversationId < 1) {
      failVal('conversationId must be a positive safe integer', { conversationId: input.conversationId })
    }
    conversationId = input.conversationId
  }
  const pluginId = parseStrictSurfaceField('pluginId', input.pluginId, MAX_SURFACE_ID_LENGTH)
  const screenId = parseStrictSurfaceField('screenId', input.screenId, MAX_SURFACE_ENTITY_ID_LENGTH)
  const profileId = parseStrictSurfaceField('profileId', input.profileId, MAX_SURFACE_ID_LENGTH)
  const entityId = parseStrictSurfaceField('entityId', input.entityId, MAX_SURFACE_ENTITY_ID_LENGTH)
  const params = opts?.surfaceParamsFirst ? earlyParams : readParams()

  if (input.surface === undefined) {
    if (opts?.required === true) failVal(`surface is required (${OMNIBOX_SURFACE_KINDS.join('|')})`)
    return undefined
  }
  if (!isOmniboxSurfaceKind(input.surface)) {
    failVal(`surface must be one of ${OMNIBOX_SURFACE_KINDS.join('|')}`, { surface: input.surface })
  }
  return pickDefined({ kind: input.surface, conversationId, profileId, pluginId, screenId, entityId, params })
}

function redactSurfaceContext(surface: OmniboxSurfaceContext, redact: (text: string) => string): OmniboxSurfaceContext {
  let params: Record<string, string> | undefined
  if (surface.params !== undefined) {
    params = {}
    for (const [k, v] of Object.entries(surface.params)) {
      const safeKey = redact(k)
      if (!FORBIDDEN_JSON_KEY_SET.has(safeKey)) definePlainJsonProperty(params, safeKey, redact(v))
    }
  }
  return pickDefined({
    kind: surface.kind,
    conversationId: surface.conversationId,
    profileId: surface.profileId !== undefined ? redact(surface.profileId) : undefined,
    pluginId: surface.pluginId !== undefined ? redact(surface.pluginId) : undefined,
    screenId: surface.screenId !== undefined ? redact(surface.screenId) : undefined,
    entityId: surface.entityId !== undefined ? redact(surface.entityId) : undefined,
    params,
  })
}

function validateOptionalLimit(limit: unknown): number | undefined {
  if (limit === undefined) return undefined
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > OMNIBOX_MAX_QUERY_LIMIT) {
    failVal(`limit must be an integer between 1 and ${OMNIBOX_MAX_QUERY_LIMIT}`, { limit, min: 1, max: OMNIBOX_MAX_QUERY_LIMIT })
  }
  return limit
}

export function matchProviderSurfaceAffinity(
  entry: ProvidedCapability<PluginSearchProvider>,
  surface: OmniboxSurfaceContext | undefined,
): OmniboxContextMatch | 'none' {
  if (surface === undefined) return 'none'
  if ((surface.kind === 'screen' || surface.kind === 'plugins') && surface.pluginId === entry.pluginId) return 'primary'
  if (entry.impl && typeof entry.impl === 'object' && Array.isArray(entry.impl.meta?.surfaces) && entry.impl.meta.surfaces.includes(surface.kind)) {
    return 'domain'
  }
  return 'none'
}

const contextMatchRank = (match: OmniboxContextMatch | undefined): number =>
  match === 'primary' ? 2 : match === 'domain' ? 1 : 0

const redactLoc = (value: LocalizedText, redact: (text: string) => string): LocalizedText =>
  redactJsonValue(value, redact) as LocalizedText

const reqStr = (v: unknown, max: number): string => {
  const s = parseBoundedSingleLine(v, max)
  if (s === undefined) throw BAD_HIT
  return s
}
const optStr = (v: unknown, max: number): string | undefined => (v === undefined ? undefined : reqStr(v, max))
const reqLoc = (v: unknown, redact: (t: string) => string): LocalizedText => {
  const loc = parseNonEmptyLocalizedText(v)
  if (loc === undefined) throw BAD_HIT
  return redactLoc(loc, redact)
}
const optLoc = (v: unknown, redact: (t: string) => string): LocalizedText | undefined =>
  v === undefined ? undefined : reqLoc(v, redact)

function sanitizeJsonValue(raw: unknown, redact: (t: string) => string, depth: number): unknown {
  if (depth > MAX_ACTION_INPUT_DEPTH) throw BAD_HIT
  if (raw === null || typeof raw === 'boolean') return raw
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw BAD_HIT
    return raw
  }
  if (typeof raw === 'string') {
    if (raw.length > MAX_ACTION_INPUT_STRING_LENGTH) throw BAD_HIT
    return redact(raw)
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_ACTION_INPUT_ARRAY_LENGTH) throw BAD_HIT
    return raw.map((item) => sanitizeJsonValue(item, redact, depth + 1))
  }
  if (!isPlainObject(raw)) throw BAD_HIT
  const entries = Object.entries(raw)
  if (entries.length > MAX_ACTION_INPUT_KEYS) throw BAD_HIT
  const out: Record<string, unknown> = {}
  for (const [key, val] of entries) {
    if (FORBIDDEN_JSON_KEY_SET.has(key) || key.length > MAX_ACTION_INPUT_KEY_LENGTH) throw BAD_HIT
    definePlainJsonProperty(out, key, sanitizeJsonValue(val, redact, depth + 1))
  }
  return out
}

function parseSecondaryAction(raw: unknown, redact: (t: string) => string): PluginSearchItemSecondaryAction {
  if (!isPlainObject(raw)) throw BAD_HIT
  const label = reqLoc(raw['label'], redact)
  const icon = optStr(raw['icon'], MAX_ICON_LENGTH)
  const hasTarget = raw['target'] !== undefined
  if (hasTarget === (raw['actionId'] !== undefined)) throw BAD_HIT

  if (hasTarget) {
    if (raw['input'] !== undefined || raw['confirm'] !== undefined || raw['successNotice'] !== undefined || raw['noticeLevel'] !== undefined) throw BAD_HIT
    const target = redact(reqStr(raw['target'], MAX_TARGET_LENGTH))
    const focusAnchor = optStr(raw['focusAnchor'], MAX_FOCUS_ANCHOR_LENGTH)
    return pickDefined({ label, target, icon, focusAnchor: focusAnchor !== undefined ? redact(focusAnchor) : undefined })
  }

  if (raw['focusAnchor'] !== undefined) throw BAD_HIT
  const actionId = redact(reqStr(raw['actionId'], MAX_ACTION_ID_LENGTH))
  let input: Record<string, unknown> | undefined
  if (raw['input'] !== undefined) {
    if (!isPlainObject(raw['input'])) throw BAD_HIT
    const sanitized = sanitizeJsonValue(raw['input'], redact, 0) as Record<string, unknown>
    if (Buffer.byteLength(JSON.stringify(sanitized), 'utf8') > MAX_ACTION_INPUT_JSON_BYTES) throw BAD_HIT
    input = sanitized
  }
  let confirm: PluginSearchItemActionConfirm | undefined
  if (raw['confirm'] !== undefined) {
    const c = raw['confirm']
    if (!isPlainObject(c) || (c['danger'] !== undefined && typeof c['danger'] !== 'boolean')) throw BAD_HIT
    confirm = pickDefined({
      title: reqLoc(c['title'], redact),
      description: optLoc(c['description'], redact),
      confirmText: optLoc(c['confirmText'], redact),
      danger: c['danger'] as boolean | undefined,
    })
  }
  const noticeLevel = raw['noticeLevel']
  if (noticeLevel !== undefined && noticeLevel !== 'info' && noticeLevel !== 'success') throw BAD_HIT
  return pickDefined({ label, actionId, input, icon, confirm, successNotice: optLoc(raw['successNotice'], redact), noticeLevel } satisfies PluginSearchItemActionSecondaryAction)
}

function validateAndProjectPluginHit(
  pluginId: string,
  raw: unknown,
  redact: (text: string) => string,
  contextMatch?: OmniboxContextMatch,
): OmniboxPluginHit | undefined {
  try {
    if (!isPlainObject(raw)) throw BAD_HIT
    const itemId = reqStr(raw['id'], MAX_ITEM_ID_LENGTH)
    const target = redact(reqStr(raw['target'], MAX_TARGET_LENGTH))
    const title = reqLoc(raw['title'], redact)
    let kind: PluginSearchItemKind | undefined
    if (raw['kind'] !== undefined) {
      if (typeof raw['kind'] !== 'string' || !VALID_KINDS.has(raw['kind'])) throw BAD_HIT
      kind = raw['kind'] as PluginSearchItemKind
    }
    let breadcrumb: LocalizedText[] | undefined
    if (raw['breadcrumb'] !== undefined) {
      if (!Array.isArray(raw['breadcrumb']) || raw['breadcrumb'].length > MAX_BREADCRUMB_SEGMENTS) throw BAD_HIT
      const segs = raw['breadcrumb'].map((seg) => reqLoc(seg, redact))
      if (segs.length > 0) breadcrumb = segs
    }
    const focusAnchor = optStr(raw['focusAnchor'], MAX_FOCUS_ANCHOR_LENGTH)
    let score: number | undefined
    if (raw['score'] !== undefined) {
      if (typeof raw['score'] !== 'number' || !Number.isFinite(raw['score'])) throw BAD_HIT
      score = Math.min(100, Math.max(0, raw['score']))
    }
    return pickDefined({
      pluginId,
      itemId,
      id: `${pluginId}/${itemId}`,
      kind,
      title,
      subtitle: optLoc(raw['subtitle'], redact),
      breadcrumb,
      icon: optStr(raw['icon'], MAX_ICON_LENGTH),
      badge: optLoc(raw['badge'], redact),
      target,
      focusAnchor: focusAnchor !== undefined ? redact(focusAnchor) : undefined,
      secondaryAction: raw['secondaryAction'] !== undefined ? parseSecondaryAction(raw['secondaryAction'], redact) : undefined,
      score,
      contextMatch,
    })
  } catch (err) {
    if (err === BAD_HIT) return undefined
    throw err
  }
}

function redactMessageHit(hit: SearchHit, redact: (text: string) => string): SearchHit {
  const snippet = redact(hit.snippet)
  return {
    ...hit,
    snippet,
    ...(hit.title !== undefined ? { title: redact(hit.title) } : {}),
    ...(hit.highlights !== undefined ? { highlights: snippet !== hit.snippet ? [] : hit.highlights } : {}),
  }
}

function mergeMessageHits(primary: readonly SearchHit[], secondary: readonly SearchHit[], limit: number): SearchHit[] {
  const seen = new Set<string>()
  const bodyConvs = new Set<number>()
  const out: SearchHit[] = []
  const push = (hits: readonly SearchHit[], skipTitleIfBody: boolean): void => {
    for (const hit of hits) {
      if (out.length >= limit) return
      const key = hit.entryId !== undefined ? `${hit.conversationId}:${hit.entryId}` : `${hit.conversationId}:title`
      if (seen.has(key) || (skipTitleIfBody && hit.entryId === undefined && bodyConvs.has(hit.conversationId))) continue
      seen.add(key)
      if (hit.entryId !== undefined) bodyConvs.add(hit.conversationId)
      out.push(hit)
    }
  }
  push(primary, false)
  push(secondary, true)
  return out
}

async function invokeProviderWithTimeout(
  pluginId: string,
  invoke: (signal: AbortSignal) => MaybePromise<PluginSearchItem[]>,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{ ok: true; items: unknown[] } | { ok: false }> {
  if (parentSignal?.aborted) return { ok: false }
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort(parentSignal?.reason ?? new Error('omnibox search aborted'))
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  try {
    const providerPromise = Promise.resolve().then(() => invoke(controller.signal))
    providerPromise.catch(() => {})
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (!settled) {
          controller.abort(new Error(`plugin ${pluginId} search timed out after ${timeoutMs}ms`))
          reject(new Error('timeout'))
        }
      }, timeoutMs)
      timer.unref?.()
    })
    const result = await Promise.race([providerPromise, timeoutPromise])
    settled = true
    return !controller.signal.aborted && Array.isArray(result) ? { ok: true, items: result } : { ok: false }
  } catch {
    settled = true
    return { ok: false }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

interface ProviderInvocationOutcome {
  readonly pluginId: string
  readonly affinity: OmniboxContextMatch | 'none'
  readonly limit: number
  readonly outcome: { ok: true; items: unknown[] } | { ok: false }
}

function collectAndSortPluginHits(
  outcomes: readonly ProviderInvocationOutcome[],
  redact: (text: string) => string,
): { items: OmniboxPluginHit[]; failedPlugins: string[] } {
  const failed = new Set<string>()
  const accepted = new Map<string, Set<string>>()
  const items: OmniboxPluginHit[] = []

  for (const { pluginId, affinity, limit, outcome } of outcomes) {
    if (!outcome.ok) {
      failed.add(pluginId)
      continue
    }
    let seenIds = accepted.get(pluginId)
    if (!seenIds) {
      seenIds = new Set<string>()
      accepted.set(pluginId, seenIds)
    }
    const contextMatch = affinity === 'none' ? undefined : affinity
    const maxScan = Math.min(outcome.items.length, MAX_RAW_ITEMS_INSPECTED_PER_PROVIDER)
    for (let i = 0; i < maxScan && seenIds.size < limit; i += 1) {
      const projected = validateAndProjectPluginHit(pluginId, outcome.items[i], redact, contextMatch)
      if (projected === undefined || seenIds.has(projected.itemId)) continue
      seenIds.add(projected.itemId)
      items.push(projected)
    }
  }

  items.sort((a, b) => contextMatchRank(b.contextMatch) - contextMatchRank(a.contextMatch) || (b.score ?? 0) - (a.score ?? 0))
  return { items, failedPlugins: [...failed].sort(compareCodeUnit) }
}

export async function runOmniboxSearch(
  deps: OmniboxSearchDeps,
  input: OmniboxSearchQuery,
  options: OmniboxSearchOptions = {},
): Promise<OmniboxSearchResponse> {
  const query = input.q.trim()
  const requestedLimit = validateOptionalLimit(input.limit)
  const messagesLimit = requestedLimit ?? OMNIBOX_DEFAULT_LIMIT
  const timeoutMs = options.providerTimeoutMs ?? OMNIBOX_DEFAULT_PROVIDER_TIMEOUT_MS
  const redact = options.redact ?? identityRedact
  const contextOnly = input.contextOnly === true

  const rawSurface = parseOmniboxSurfaceContext(input, { surfaceParamsFirst: options.surfaceParamsFirst })
  const surface = rawSurface !== undefined ? redactSurfaceContext(rawSurface, redact) : undefined
  const activeConversationId = input.conversationId ?? surface?.conversationId

  const scheduled = deps.plugins
    .consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)
    .flatMap((entry) => {
      const affinity = matchProviderSurfaceAffinity(entry, surface)
      if (contextOnly && affinity === 'none') return []
      const limit =
        requestedLimit !== undefined
          ? Math.min(requestedLimit, OMNIBOX_MAX_ITEMS_PER_PLUGIN)
          : contextOnly
            ? OMNIBOX_CONTEXT_ONLY_DEFAULT_LIMIT
            : affinity === 'primary'
              ? OMNIBOX_PRIMARY_PROVIDER_LIMIT
              : OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN
      return [{ entry, affinity, limit }]
    })

  const runFtsSafe = async (searchOpts: SearchOptions): Promise<{ hits: SearchHit[]; unavailable: boolean }> => {
    try {
      const raw = await Promise.resolve().then(() => deps.conversations.search(query, searchOpts))
      const rawHits = raw && typeof raw === 'object' && Array.isArray(raw.hits) ? raw.hits : undefined
      return rawHits === undefined
        ? { hits: [], unavailable: true }
        : { hits: rawHits.map((hit) => redactMessageHit(hit, redact)), unavailable: false }
    } catch {
      return { hits: [], unavailable: true }
    }
  }

  const messagesPromise: Promise<{ messages: SearchHit[]; unavailable: boolean }> = (() => {
    if (contextOnly) {
      if (surface?.kind === 'conversation' && activeConversationId !== undefined) {
        return runFtsSafe({
          conversationId: activeConversationId,
          limit: messagesLimit,
          maxPerConversation: Math.min(messagesLimit, MAX_SEARCH_PER_CONVERSATION),
        }).then((r) => ({ messages: r.hits, unavailable: r.unavailable }))
      }
      if (surface && (surface.kind === 'conversation' || surface.kind === 'overview' || surface.kind === 'agent')) {
        return runFtsSafe({
          limit: messagesLimit,
          ...(surface.kind === 'agent' && surface.profileId !== undefined ? { profileId: surface.profileId } : {}),
        }).then((r) => ({ messages: r.hits, unavailable: r.unavailable }))
      }
      return Promise.resolve({ messages: [], unavailable: false })
    }
    if (activeConversationId !== undefined) {
      const currentLimit = Math.min(messagesLimit, OMNIBOX_CURRENT_CONVERSATION_FTS_LIMIT)
      return Promise.all([
        runFtsSafe({ conversationId: activeConversationId, limit: currentLimit, maxPerConversation: currentLimit }),
        runFtsSafe({ limit: messagesLimit }),
      ]).then(([cur, glob]) => ({
        messages: mergeMessageHits(cur.hits, glob.hits, messagesLimit),
        unavailable: cur.unavailable || glob.unavailable,
      }))
    }
    return runFtsSafe({ limit: messagesLimit }).then((r) => ({ messages: r.hits, unavailable: r.unavailable }))
  })()

  const providersPromise = Promise.all(
    scheduled.map(async ({ entry, affinity, limit }): Promise<ProviderInvocationOutcome> => {
      if (!entry.impl || typeof entry.impl !== 'object' || typeof entry.impl.search !== 'function') {
        return { pluginId: entry.pluginId, affinity, limit, outcome: { ok: false } }
      }
      const pluginQuery: PluginSearchQuery = pickDefined({
        query,
        limit,
        locale: input.locale,
        conversationId: activeConversationId,
        surface,
      })
      return {
        pluginId: entry.pluginId,
        affinity,
        limit,
        outcome: await invokeProviderWithTimeout(entry.pluginId, (s) => entry.impl.search(pluginQuery, s), options.signal, timeoutMs),
      }
    }),
  )

  const [messagesOutcome, providerOutcomes] = await Promise.all([messagesPromise, providersPromise])
  const { items: pluginItems, failedPlugins } = collectAndSortPluginHits(providerOutcomes, redact)
  return {
    query,
    messages: messagesOutcome.messages,
    pluginItems,
    ...(messagesOutcome.unavailable ? { messagesUnavailable: true } : {}),
    ...(failedPlugins.length > 0 ? { failedPlugins } : {}),
  }
}

export async function runOmniboxSuggest(
  deps: OmniboxSuggestDeps,
  input: OmniboxSuggestQuery,
  options: OmniboxSearchOptions = {},
): Promise<OmniboxSuggestResponse> {
  const requestedLimit = validateOptionalLimit(input.limit)
  const totalLimit = requestedLimit ?? OMNIBOX_DEFAULT_LIMIT
  const timeoutMs = options.providerTimeoutMs ?? OMNIBOX_DEFAULT_PROVIDER_TIMEOUT_MS
  const redact = options.redact ?? identityRedact
  const rawSurface = parseOmniboxSurfaceContext(input, { required: true, surfaceParamsFirst: options.surfaceParamsFirst })
  const surface = redactSurfaceContext(rawSurface, redact)

  const scheduled = deps.plugins
    .consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)
    .flatMap((entry) => {
      const affinity = matchProviderSurfaceAffinity(entry, surface)
      if (affinity === 'none' || !entry.impl || typeof entry.impl !== 'object' || typeof entry.impl.suggest !== 'function') {
        return []
      }
      const cap = affinity === 'primary' ? OMNIBOX_PRIMARY_PROVIDER_LIMIT : OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN
      return [{ entry, affinity, limit: Math.min(requestedLimit ?? cap, cap) }]
    })

  const providerOutcomes = await Promise.all(
    scheduled.map(async ({ entry, affinity, limit }): Promise<ProviderInvocationOutcome> => {
      const suggestQuery: PluginSearchSuggestQuery = pickDefined({
        limit,
        locale: input.locale,
        conversationId: surface.conversationId,
        surface,
      })
      return {
        pluginId: entry.pluginId,
        affinity,
        limit,
        outcome: await invokeProviderWithTimeout(entry.pluginId, (s) => entry.impl.suggest!(suggestQuery, s), options.signal, timeoutMs),
      }
    }),
  )

  const { items: sortedItems, failedPlugins } = collectAndSortPluginHits(providerOutcomes, redact)
  return {
    surface,
    items: sortedItems.length > totalLimit ? sortedItems.slice(0, totalLimit) : sortedItems,
    ...(failedPlugins.length > 0 ? { failedPlugins } : {}),
  }
}
