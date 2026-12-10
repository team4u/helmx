/**
 * Global Omnibox async search & empty-state suggestion aggregation
 * (composition layer above ConversationService + PluginHost).
 *
 * Keeps `ConversationService.search` (`GET /api/search`) completely pure and decoupled from
 * `PluginHost`, while running FTS5 message search and active `helmx.search` capability
 * providers in parallel with strict per-plugin timeout isolation, runtime shape validation,
 * surface-context affinity (zero hardcoded plugin IDs), per-plugin result caps, SecretStash
 * redaction, and honest partial-failure diagnostics.
 */
import {
  FORBIDDEN_JSON_KEY_SET,
  HELMX_SEARCH_CAPABILITY_ID,
  OMNIBOX_SURFACE_KINDS,
  PLUGIN_SEARCH_ITEM_KINDS,
  HelmxError,
  assertNoForbiddenJsonKeys,
  compareCodeUnit,
  definePlainJsonProperty,
  isOmniboxSurfaceKind,
  isPlainObject,
  parseNonEmptyLocalizedText,
  type HelmxLocale,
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
  type PluginSearchItemKind,
  type PluginSearchItemSecondaryAction,
  type PluginSearchProvider,
  type PluginSearchQuery,
  type PluginSearchSuggestQuery,
  type ProvidedCapability,
  type SearchHit,
} from '@helmx/protocol'
import type { PluginHost } from '../plugins/index.js'
import type { ConversationService } from './conversation-service.js'
import { DEFAULT_SEARCH_LIMIT, type SearchOptions } from './fts-search.js'

export const OMNIBOX_DEFAULT_LIMIT = DEFAULT_SEARCH_LIMIT
export const OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN = 8
export const OMNIBOX_PRIMARY_PROVIDER_LIMIT = 12
export const OMNIBOX_CONTEXT_ONLY_DEFAULT_LIMIT = 16
export const OMNIBOX_MAX_ITEMS_PER_PLUGIN = 50
export const OMNIBOX_DEFAULT_PROVIDER_TIMEOUT_MS = 200

const OMNIBOX_CURRENT_CONVERSATION_FTS_LIMIT = 4
const MAX_SEARCH_PER_CONVERSATION = 20
const MAX_QUERY_LIMIT = 100
const MAX_ITEM_ID_LENGTH = 256
const MAX_TARGET_LENGTH = 512
const MAX_ICON_LENGTH = 64
const MAX_FOCUS_ANCHOR_LENGTH = 256
const MAX_ACTION_ID_LENGTH = 128
const MAX_ACTION_INPUT_DEPTH = 4
const MAX_ACTION_INPUT_KEYS = 32
const MAX_ACTION_INPUT_ARRAY_LENGTH = 32
const MAX_ACTION_INPUT_STRING_LENGTH = 1024
const MAX_ACTION_INPUT_JSON_BYTES = 4096
const MAX_BREADCRUMB_SEGMENTS = 8
const MAX_RAW_ITEMS_INSPECTED_PER_PROVIDER = 256
const MAX_SURFACE_ID_LENGTH = 128
const MAX_SURFACE_ENTITY_ID_LENGTH = 256
const MAX_SURFACE_PARAM_KEYS = 8
const MAX_SURFACE_PARAM_KEY_LENGTH = 128
const MAX_SURFACE_PARAM_VALUE_LENGTH = 128
const MAX_SURFACE_PARAMS_RAW_LENGTH = 4096
const SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/
const VALID_KINDS: ReadonlySet<string> = new Set(PLUGIN_SEARCH_ITEM_KINDS)

export interface OmniboxSuggestDeps {
  readonly plugins: Pick<PluginHost, 'consumeCapability'>
}

export interface OmniboxSearchDeps extends OmniboxSuggestDeps {
  readonly conversations: Pick<ConversationService, 'search'>
}

export interface OmniboxSearchOptions {
  readonly signal?: AbortSignal
  readonly redact?: (text: string) => string
  /** Per-provider execution budget in milliseconds (defaults to `OMNIBOX_DEFAULT_PROVIDER_TIMEOUT_MS`). */
  readonly providerTimeoutMs?: number
}

const identityRedact = (text: string): string => text

function parseBoundedSingleLineString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength || SINGLE_LINE_CONTROL_RE.test(trimmed)) {
    return undefined
  }
  return trimmed
}

function parseStrictTrimmedSurfaceField(
  field: string,
  value: unknown,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    value !== value.trim() ||
    SINGLE_LINE_CONTROL_RE.test(value)
  ) {
    throw new HelmxError(
      'validation_error',
      `${field} must be a trimmed non-empty single-line string (max ${maxLength} chars)`,
      400,
      { field },
    )
  }
  return value
}

/**
 * Strictly parse and validate `surfaceParams` JSON string:
 * plain JSON object of string->string, max 8 keys, max 128 chars per key/value,
 * rejecting prototype-pollution keys (`__proto__`, `constructor`, `prototype`) and invalid JSON with 400.
 */
export function parseSurfaceParams(raw: string): Record<string, string> {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > MAX_SURFACE_PARAMS_RAW_LENGTH) {
    throw new HelmxError(
      'validation_error',
      `surfaceParams must be a non-empty JSON object string (max ${MAX_SURFACE_PARAMS_RAW_LENGTH} chars)`,
      400,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HelmxError('validation_error', 'surfaceParams must be valid JSON', 400)
  }
  if (!isPlainObject(parsed)) {
    throw new HelmxError('validation_error', 'surfaceParams must be a plain JSON object of string values', 400)
  }
  assertNoForbiddenJsonKeys(parsed, 'surfaceParams', {
    makeError: (reason, extra) => new HelmxError('validation_error', `surfaceParams ${reason}`, 400, extra),
  })
  const keys = Object.keys(parsed)
  if (keys.length > MAX_SURFACE_PARAM_KEYS) {
    throw new HelmxError(
      'validation_error',
      `surfaceParams exceeds maximum of ${MAX_SURFACE_PARAM_KEYS} keys`,
      400,
      { maxKeys: MAX_SURFACE_PARAM_KEYS, count: keys.length },
    )
  }
  const out: Record<string, string> = {}
  for (const key of keys) {
    if (FORBIDDEN_JSON_KEY_SET.has(key)) {
      throw new HelmxError(
        'validation_error',
        `surfaceParams contains forbidden prototype key "${key}"`,
        400,
        { key },
      )
    }
    if (key.length === 0 || key.length > MAX_SURFACE_PARAM_KEY_LENGTH || SINGLE_LINE_CONTROL_RE.test(key)) {
      throw new HelmxError(
        'validation_error',
        `surfaceParams key must be a non-empty single-line string (max ${MAX_SURFACE_PARAM_KEY_LENGTH} chars)`,
        400,
      )
    }
    const val = parsed[key]
    if (typeof val !== 'string' || val.length > MAX_SURFACE_PARAM_VALUE_LENGTH || SINGLE_LINE_CONTROL_RE.test(val)) {
      throw new HelmxError(
        'validation_error',
        `surfaceParams.${key} must be a single-line string (max ${MAX_SURFACE_PARAM_VALUE_LENGTH} chars)`,
        400,
        { key },
      )
    }
    definePlainJsonProperty(out, key, val)
  }
  return out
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

export function parseOmniboxSurfaceContext(
  input: OmniboxSurfaceQueryFields,
  opts: { required: true },
): OmniboxSurfaceContext
export function parseOmniboxSurfaceContext(
  input: OmniboxSurfaceQueryFields,
  opts?: { required?: boolean },
): OmniboxSurfaceContext | undefined
export function parseOmniboxSurfaceContext(
  input: OmniboxSurfaceQueryFields,
  opts?: { required?: boolean },
): OmniboxSurfaceContext | undefined {
  // Always validate auxiliary surface fields & surfaceParams even when `surface` is omitted
  // so malformed payloads never fail silently.
  let conversationId: number | undefined
  if (input.conversationId !== undefined) {
    if (
      typeof input.conversationId !== 'number' ||
      !Number.isSafeInteger(input.conversationId) ||
      input.conversationId < 1
    ) {
      throw new HelmxError('validation_error', 'conversationId must be a positive safe integer', 400, {
        conversationId: input.conversationId,
      })
    }
    conversationId = input.conversationId
  }
  const pluginId = parseStrictTrimmedSurfaceField('pluginId', input.pluginId, MAX_SURFACE_ID_LENGTH)
  const screenId = parseStrictTrimmedSurfaceField('screenId', input.screenId, MAX_SURFACE_ENTITY_ID_LENGTH)
  const profileId = parseStrictTrimmedSurfaceField('profileId', input.profileId, MAX_SURFACE_ID_LENGTH)
  const entityId = parseStrictTrimmedSurfaceField('entityId', input.entityId, MAX_SURFACE_ENTITY_ID_LENGTH)
  const params =
    input.surfaceParams !== undefined ? parseSurfaceParams(input.surfaceParams as string) : undefined

  if (input.surface === undefined) {
    if (opts?.required === true) {
      throw new HelmxError(
        'validation_error',
        `surface is required (${OMNIBOX_SURFACE_KINDS.join('|')})`,
        400,
      )
    }
    return undefined
  }
  if (!isOmniboxSurfaceKind(input.surface)) {
    throw new HelmxError(
      'validation_error',
      `surface must be one of ${OMNIBOX_SURFACE_KINDS.join('|')}`,
      400,
      { surface: input.surface },
    )
  }

  return {
    kind: input.surface,
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(screenId !== undefined ? { screenId } : {}),
    ...(entityId !== undefined ? { entityId } : {}),
    ...(params !== undefined ? { params } : {}),
  }
}

function redactSurfaceContext(
  surface: OmniboxSurfaceContext,
  redact: (text: string) => string,
): OmniboxSurfaceContext {
  let redactedParams: Record<string, string> | undefined
  if (surface.params !== undefined) {
    redactedParams = {}
    for (const [key, value] of Object.entries(surface.params)) {
      const safeKey = redact(key)
      if (FORBIDDEN_JSON_KEY_SET.has(safeKey)) continue
      definePlainJsonProperty(redactedParams, safeKey, redact(value))
    }
  }
  return {
    kind: surface.kind,
    ...(surface.conversationId !== undefined ? { conversationId: surface.conversationId } : {}),
    ...(surface.profileId !== undefined ? { profileId: redact(surface.profileId) } : {}),
    ...(surface.pluginId !== undefined ? { pluginId: redact(surface.pluginId) } : {}),
    ...(surface.screenId !== undefined ? { screenId: redact(surface.screenId) } : {}),
    ...(surface.entityId !== undefined ? { entityId: redact(surface.entityId) } : {}),
    ...(redactedParams !== undefined ? { params: redactedParams } : {}),
  }
}

function validateOptionalLimit(limit: unknown): number | undefined {
  if (limit === undefined) return undefined
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    throw new HelmxError('validation_error', `limit must be an integer between 1 and ${MAX_QUERY_LIMIT}`, 400, {
      limit,
      min: 1,
      max: MAX_QUERY_LIMIT,
    })
  }
  return limit
}

/**
 * Generic, zero-plugin-ID-hardcoded surface affinity check for active `helmx.search` providers:
 * - `'primary'` when the active surface is a plugin screen or plugin detail belonging to `entry.pluginId`;
 * - `'domain'` when the provider explicitly declares `meta.surfaces` containing `surface.kind`;
 * - `'none'` otherwise.
 */
export function matchProviderSurfaceAffinity(
  entry: ProvidedCapability<PluginSearchProvider>,
  surface: OmniboxSurfaceContext | undefined,
): OmniboxContextMatch | 'none' {
  if (surface === undefined) return 'none'
  if (
    (surface.kind === 'screen' || surface.kind === 'plugins') &&
    surface.pluginId !== undefined &&
    surface.pluginId === entry.pluginId
  ) {
    return 'primary'
  }
  if (
    entry.impl !== null &&
    typeof entry.impl === 'object' &&
    Array.isArray(entry.impl.meta?.surfaces) &&
    entry.impl.meta.surfaces.includes(surface.kind)
  ) {
    return 'domain'
  }
  return 'none'
}

function contextMatchRank(match: OmniboxContextMatch | undefined): number {
  if (match === 'primary') return 2
  if (match === 'domain') return 1
  return 0
}

function redactLocalizedText(value: LocalizedText, redact: (text: string) => string): LocalizedText {
  if (typeof value === 'string') return redact(value)
  const out: Partial<Record<HelmxLocale, string>> = {}
  for (const [locale, text] of Object.entries(value)) {
    if (typeof text === 'string') {
      out[locale as HelmxLocale] = redact(text)
    }
  }
  return out
}

function sanitizeSecondaryActionJsonValue(
  raw: unknown,
  redact: (text: string) => string,
  depth: number,
): { ok: true; value: unknown } | { ok: false } {
  if (depth > MAX_ACTION_INPUT_DEPTH) return { ok: false }
  if (raw === null || typeof raw === 'boolean') return { ok: true, value: raw }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { ok: true, value: raw } : { ok: false }
  }
  if (typeof raw === 'string') {
    if (raw.length > MAX_ACTION_INPUT_STRING_LENGTH) return { ok: false }
    return { ok: true, value: redact(raw) }
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_ACTION_INPUT_ARRAY_LENGTH) return { ok: false }
    const out: unknown[] = []
    for (const item of raw) {
      const sanitized = sanitizeSecondaryActionJsonValue(item, redact, depth + 1)
      if (!sanitized.ok) return { ok: false }
      out.push(sanitized.value)
    }
    return { ok: true, value: out }
  }
  if (isPlainObject(raw)) {
    const entries = Object.entries(raw)
    if (entries.length > MAX_ACTION_INPUT_KEYS) return { ok: false }
    const out: Record<string, unknown> = {}
    for (const [key, val] of entries) {
      if (FORBIDDEN_JSON_KEY_SET.has(key) || key.length > MAX_SURFACE_PARAM_KEY_LENGTH) return { ok: false }
      const sanitized = sanitizeSecondaryActionJsonValue(val, redact, depth + 1)
      if (!sanitized.ok) return { ok: false }
      definePlainJsonProperty(out, key, sanitized.value)
    }
    return { ok: true, value: out }
  }
  return { ok: false }
}

function sanitizeSecondaryActionInput(
  raw: unknown,
  redact: (text: string) => string,
): Record<string, unknown> | undefined {
  if (!isPlainObject(raw)) return undefined
  const sanitized = sanitizeSecondaryActionJsonValue(raw, redact, 0)
  if (!sanitized.ok || !isPlainObject(sanitized.value)) return undefined
  try {
    if (Buffer.byteLength(JSON.stringify(sanitized.value), 'utf8') > MAX_ACTION_INPUT_JSON_BYTES) {
      return undefined
    }
  } catch {
    return undefined
  }
  return sanitized.value
}

function validateSecondaryActionConfirm(
  raw: unknown,
  redact: (text: string) => string,
): PluginSearchItemActionConfirm | undefined {
  if (!isPlainObject(raw)) return undefined
  const title = parseNonEmptyLocalizedText(raw['title'])
  if (title === undefined) return undefined
  let description: LocalizedText | undefined
  if (raw['description'] !== undefined) {
    description = parseNonEmptyLocalizedText(raw['description'])
    if (description === undefined) return undefined
  }
  let confirmText: LocalizedText | undefined
  if (raw['confirmText'] !== undefined) {
    confirmText = parseNonEmptyLocalizedText(raw['confirmText'])
    if (confirmText === undefined) return undefined
  }
  let danger: boolean | undefined
  if (raw['danger'] !== undefined) {
    if (typeof raw['danger'] !== 'boolean') return undefined
    danger = raw['danger']
  }
  return {
    title: redactLocalizedText(title, redact),
    ...(description !== undefined ? { description: redactLocalizedText(description, redact) } : {}),
    ...(confirmText !== undefined ? { confirmText: redactLocalizedText(confirmText, redact) } : {}),
    ...(danger !== undefined ? { danger } : {}),
  }
}

function validateAndProjectPluginHit(
  pluginId: string,
  raw: unknown,
  redact: (text: string) => string,
  contextMatch?: OmniboxContextMatch,
): OmniboxPluginHit | undefined {
  if (!isPlainObject(raw)) return undefined

  const itemId = parseBoundedSingleLineString(raw['id'], MAX_ITEM_ID_LENGTH)
  if (itemId === undefined) return undefined

  const target = parseBoundedSingleLineString(raw['target'], MAX_TARGET_LENGTH)
  if (target === undefined) return undefined

  const title = parseNonEmptyLocalizedText(raw['title'])
  if (title === undefined) return undefined

  let kind: PluginSearchItemKind | undefined
  if (raw['kind'] !== undefined) {
    if (typeof raw['kind'] !== 'string' || !VALID_KINDS.has(raw['kind'])) return undefined
    kind = raw['kind'] as PluginSearchItemKind
  }

  let subtitle: LocalizedText | undefined
  if (raw['subtitle'] !== undefined) {
    subtitle = parseNonEmptyLocalizedText(raw['subtitle'])
    if (subtitle === undefined) return undefined
  }

  let breadcrumb: LocalizedText[] | undefined
  if (raw['breadcrumb'] !== undefined) {
    if (!Array.isArray(raw['breadcrumb']) || raw['breadcrumb'].length > MAX_BREADCRUMB_SEGMENTS) {
      return undefined
    }
    const parsedSegments: LocalizedText[] = []
    for (const seg of raw['breadcrumb']) {
      const parsed = parseNonEmptyLocalizedText(seg)
      if (parsed === undefined) return undefined
      parsedSegments.push(redactLocalizedText(parsed, redact))
    }
    if (parsedSegments.length > 0) breadcrumb = parsedSegments
  }

  let icon: string | undefined
  if (raw['icon'] !== undefined) {
    icon = parseBoundedSingleLineString(raw['icon'], MAX_ICON_LENGTH)
    if (icon === undefined) return undefined
  }

  let badge: LocalizedText | undefined
  if (raw['badge'] !== undefined) {
    badge = parseNonEmptyLocalizedText(raw['badge'])
    if (badge === undefined) return undefined
  }

  let focusAnchor: string | undefined
  if (raw['focusAnchor'] !== undefined) {
    focusAnchor = parseBoundedSingleLineString(raw['focusAnchor'], MAX_FOCUS_ANCHOR_LENGTH)
    if (focusAnchor === undefined) return undefined
  }

  let secondaryAction: PluginSearchItemSecondaryAction | undefined
  if (raw['secondaryAction'] !== undefined) {
    const rawSecondary = raw['secondaryAction']
    if (!isPlainObject(rawSecondary)) return undefined
    const secLabel = parseNonEmptyLocalizedText(rawSecondary['label'])
    if (secLabel === undefined) return undefined
    let secIcon: string | undefined
    if (rawSecondary['icon'] !== undefined) {
      secIcon = parseBoundedSingleLineString(rawSecondary['icon'], MAX_ICON_LENGTH)
      if (secIcon === undefined) return undefined
    }
    const hasTarget = rawSecondary['target'] !== undefined
    const hasActionId = rawSecondary['actionId'] !== undefined
    if (hasTarget === hasActionId) return undefined

    if (hasTarget) {
      if (
        rawSecondary['input'] !== undefined ||
        rawSecondary['confirm'] !== undefined ||
        rawSecondary['successNotice'] !== undefined
      ) {
        return undefined
      }
      const secTarget = parseBoundedSingleLineString(rawSecondary['target'], MAX_TARGET_LENGTH)
      if (secTarget === undefined) return undefined
      let secFocusAnchor: string | undefined
      if (rawSecondary['focusAnchor'] !== undefined) {
        secFocusAnchor = parseBoundedSingleLineString(rawSecondary['focusAnchor'], MAX_FOCUS_ANCHOR_LENGTH)
        if (secFocusAnchor === undefined) return undefined
      }
      secondaryAction = {
        label: redactLocalizedText(secLabel, redact),
        target: redact(secTarget),
        ...(secIcon !== undefined ? { icon: secIcon } : {}),
        ...(secFocusAnchor !== undefined ? { focusAnchor: redact(secFocusAnchor) } : {}),
      }
    } else {
      if (rawSecondary['focusAnchor'] !== undefined) return undefined
      const secActionId = parseBoundedSingleLineString(rawSecondary['actionId'], MAX_ACTION_ID_LENGTH)
      if (secActionId === undefined) return undefined
      let secInput: Record<string, unknown> | undefined
      if (rawSecondary['input'] !== undefined) {
        secInput = sanitizeSecondaryActionInput(rawSecondary['input'], redact)
        if (secInput === undefined) return undefined
      }
      let secConfirm: PluginSearchItemActionConfirm | undefined
      if (rawSecondary['confirm'] !== undefined) {
        secConfirm = validateSecondaryActionConfirm(rawSecondary['confirm'], redact)
        if (secConfirm === undefined) return undefined
      }
      let secSuccessNotice: LocalizedText | undefined
      if (rawSecondary['successNotice'] !== undefined) {
        secSuccessNotice = parseNonEmptyLocalizedText(rawSecondary['successNotice'])
        if (secSuccessNotice === undefined) return undefined
      }
      secondaryAction = {
        label: redactLocalizedText(secLabel, redact),
        actionId: redact(secActionId),
        ...(secInput !== undefined ? { input: secInput } : {}),
        ...(secIcon !== undefined ? { icon: secIcon } : {}),
        ...(secConfirm !== undefined ? { confirm: secConfirm } : {}),
        ...(secSuccessNotice !== undefined ? { successNotice: redactLocalizedText(secSuccessNotice, redact) } : {}),
      }
    }
  }

  let score: number | undefined
  if (raw['score'] !== undefined) {
    if (typeof raw['score'] !== 'number' || !Number.isFinite(raw['score'])) return undefined
    score = Math.min(100, Math.max(0, raw['score']))
  }

  return {
    pluginId,
    itemId,
    id: `${pluginId}/${itemId}`,
    ...(kind !== undefined ? { kind } : {}),
    title: redactLocalizedText(title, redact),
    ...(subtitle !== undefined ? { subtitle: redactLocalizedText(subtitle, redact) } : {}),
    ...(breadcrumb !== undefined ? { breadcrumb } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(badge !== undefined ? { badge: redactLocalizedText(badge, redact) } : {}),
    target: redact(target),
    ...(focusAnchor !== undefined ? { focusAnchor: redact(focusAnchor) } : {}),
    ...(secondaryAction !== undefined ? { secondaryAction } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(contextMatch !== undefined ? { contextMatch } : {}),
  }
}

function redactMessageHit(hit: SearchHit, redact: (text: string) => string): SearchHit {
  const redactedSnippet = redact(hit.snippet)
  const snippetChanged = redactedSnippet !== hit.snippet
  const redactedTitle = hit.title !== undefined ? redact(hit.title) : undefined
  return {
    ...hit,
    snippet: redactedSnippet,
    ...(redactedTitle !== undefined ? { title: redactedTitle } : {}),
    ...(hit.highlights !== undefined ? { highlights: snippetChanged ? [] : hit.highlights } : {}),
  }
}

function hitDedupKey(hit: SearchHit): string {
  return hit.entryId !== undefined ? `${hit.conversationId}:${hit.entryId}` : `${hit.conversationId}:title`
}

function mergeMessageHits(
  primary: readonly SearchHit[],
  secondary: readonly SearchHit[],
  limit: number,
): SearchHit[] {
  const seenKeys = new Set<string>()
  const bodyMatchedConvs = new Set<number>()
  const out: SearchHit[] = []
  for (const hit of primary) {
    const key = hitDedupKey(hit)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    if (hit.entryId !== undefined) bodyMatchedConvs.add(hit.conversationId)
    out.push(hit)
    if (out.length >= limit) return out
  }
  for (const hit of secondary) {
    const key = hitDedupKey(hit)
    if (seenKeys.has(key)) continue
    if (hit.entryId === undefined && bodyMatchedConvs.has(hit.conversationId)) continue
    seenKeys.add(key)
    if (hit.entryId !== undefined) bodyMatchedConvs.add(hit.conversationId)
    out.push(hit)
    if (out.length >= limit) return out
  }
  return out
}

async function invokeProviderWithTimeout(
  pluginId: string,
  invoke: (signal: AbortSignal) => MaybePromise<PluginSearchItem[]>,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{ ok: true; items: unknown[] } | { ok: false }> {
  if (parentSignal?.aborted) {
    return { ok: false }
  }

  const controller = new AbortController()
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason ?? new Error('omnibox search aborted'))
  }
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  try {
    const providerPromise = Promise.resolve().then(() => invoke(controller.signal))
    // Suppress unhandled rejection if provider rejects after timeout wins the race.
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
    if (controller.signal.aborted || !Array.isArray(result)) {
      return { ok: false }
    }
    return { ok: true, items: result }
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
  const failedPluginSet = new Set<string>()
  const acceptedByPlugin = new Map<string, Set<string>>()
  const items: OmniboxPluginHit[] = []

  for (const { pluginId, affinity, limit, outcome } of outcomes) {
    if (!outcome.ok) {
      failedPluginSet.add(pluginId)
      continue
    }
    let seenIds = acceptedByPlugin.get(pluginId)
    if (seenIds === undefined) {
      seenIds = new Set<string>()
      acceptedByPlugin.set(pluginId, seenIds)
    }
    const contextMatch = affinity === 'none' ? undefined : affinity
    const maxScan = Math.min(outcome.items.length, MAX_RAW_ITEMS_INSPECTED_PER_PROVIDER)
    for (let i = 0; i < maxScan && seenIds.size < limit; i += 1) {
      const projected = validateAndProjectPluginHit(pluginId, outcome.items[i], redact, contextMatch)
      if (projected === undefined) continue
      if (seenIds.has(projected.itemId)) continue
      seenIds.add(projected.itemId)
      items.push(projected)
    }
  }

  items.sort((a, b) => {
    const tierDiff = contextMatchRank(b.contextMatch) - contextMatchRank(a.contextMatch)
    if (tierDiff !== 0) return tierDiff
    return (b.score ?? 0) - (a.score ?? 0)
  })

  return {
    items,
    failedPlugins: [...failedPluginSet].sort(compareCodeUnit),
  }
}

/**
 * Runs conversation FTS5 search and active `helmx.search` capability providers in parallel,
 * with optional surface-context affinity, boosted caps, current-conversation FTS recall,
 * and `contextOnly` scoping. Never crashes the full response when FTS or any individual
 * plugin provider fails or times out; surfaces honest `messagesUnavailable` and `failedPlugins`.
 */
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

  const rawSurface = parseOmniboxSurfaceContext(input, { required: false })
  const surface = rawSurface !== undefined ? redactSurfaceContext(rawSurface, redact) : undefined
  const activeConversationId = input.conversationId ?? surface?.conversationId

  const providers = deps.plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)

  const scheduledProviders: Array<{
    entry: ProvidedCapability<PluginSearchProvider>
    affinity: OmniboxContextMatch | 'none'
    limit: number
  }> = []
  for (const entry of providers) {
    const affinity = matchProviderSurfaceAffinity(entry, surface)
    if (contextOnly && affinity === 'none') continue
    const limit =
      requestedLimit !== undefined
        ? Math.min(requestedLimit, OMNIBOX_MAX_ITEMS_PER_PLUGIN)
        : contextOnly
          ? OMNIBOX_CONTEXT_ONLY_DEFAULT_LIMIT
          : affinity === 'primary'
            ? OMNIBOX_PRIMARY_PROVIDER_LIMIT
            : OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN
    scheduledProviders.push({ entry, affinity, limit })
  }

  const runFtsSafe = async (
    searchOpts: SearchOptions,
  ): Promise<{ hits: SearchHit[]; unavailable: boolean }> => {
    try {
      const raw = await Promise.resolve().then(() => deps.conversations.search(query, searchOpts))
      const rawHits = raw !== null && typeof raw === 'object' && Array.isArray(raw.hits) ? raw.hits : undefined
      if (rawHits === undefined) {
        return { hits: [], unavailable: true }
      }
      return {
        hits: rawHits.map((hit) => redactMessageHit(hit, redact)),
        unavailable: false,
      }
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
        }).then((res) => ({ messages: res.hits, unavailable: res.unavailable }))
      }
      if (
        surface !== undefined &&
        (surface.kind === 'conversation' || surface.kind === 'overview' || surface.kind === 'agent')
      ) {
        return runFtsSafe({
          limit: messagesLimit,
          ...(surface.kind === 'agent' && surface.profileId !== undefined
            ? { profileId: surface.profileId }
            : {}),
        }).then((res) => ({
          messages: res.hits,
          unavailable: res.unavailable,
        }))
      }
      return Promise.resolve({ messages: [], unavailable: false })
    }

    if (activeConversationId !== undefined) {
      const currentLimit = Math.min(messagesLimit, OMNIBOX_CURRENT_CONVERSATION_FTS_LIMIT)
      return Promise.all([
        runFtsSafe({
          conversationId: activeConversationId,
          limit: currentLimit,
          maxPerConversation: currentLimit,
        }),
        runFtsSafe({ limit: messagesLimit }),
      ]).then(([currentRes, globalRes]) => ({
        messages: mergeMessageHits(currentRes.hits, globalRes.hits, messagesLimit),
        unavailable: currentRes.unavailable || globalRes.unavailable,
      }))
    }

    return runFtsSafe({ limit: messagesLimit }).then((res) => ({
      messages: res.hits,
      unavailable: res.unavailable,
    }))
  })()

  const providersPromise = Promise.all(
    scheduledProviders.map(async ({ entry, affinity, limit }): Promise<ProviderInvocationOutcome> => {
      if (
        entry.impl === null ||
        typeof entry.impl !== 'object' ||
        typeof entry.impl.search !== 'function'
      ) {
        return { pluginId: entry.pluginId, affinity, limit, outcome: { ok: false } }
      }
      const pluginQuery: PluginSearchQuery = {
        query,
        limit,
        ...(input.locale !== undefined ? { locale: input.locale } : {}),
        ...(activeConversationId !== undefined ? { conversationId: activeConversationId } : {}),
        ...(surface !== undefined ? { surface } : {}),
      }
      return {
        pluginId: entry.pluginId,
        affinity,
        limit,
        outcome: await invokeProviderWithTimeout(
          entry.pluginId,
          (signal) => entry.impl.search(pluginQuery, signal),
          options.signal,
          timeoutMs,
        ),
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

/**
 * Runs empty-state context-aware suggestions against ONLY active `helmx.search` providers
 * that match the active `surface` (`primary` or `domain`) AND implement `suggest()`.
 * Enforces the same timeout isolation, shape validation, SecretStash redaction,
 * `contextMatch` stamping, and `primary > domain` sorting as `runOmniboxSearch`.
 */
export async function runOmniboxSuggest(
  deps: OmniboxSuggestDeps,
  input: OmniboxSuggestQuery,
  options: OmniboxSearchOptions = {},
): Promise<OmniboxSuggestResponse> {
  const requestedLimit = validateOptionalLimit(input.limit)
  const totalLimit = requestedLimit ?? OMNIBOX_DEFAULT_LIMIT
  const timeoutMs = options.providerTimeoutMs ?? OMNIBOX_DEFAULT_PROVIDER_TIMEOUT_MS
  const redact = options.redact ?? identityRedact

  const rawSurface = parseOmniboxSurfaceContext(input, { required: true })
  const surface = redactSurfaceContext(rawSurface, redact)

  const providers = deps.plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)

  const scheduledProviders: Array<{
    entry: ProvidedCapability<PluginSearchProvider>
    affinity: OmniboxContextMatch
    limit: number
  }> = []
  for (const entry of providers) {
    const affinity = matchProviderSurfaceAffinity(entry, surface)
    if (affinity === 'none') continue
    if (
      entry.impl === null ||
      typeof entry.impl !== 'object' ||
      typeof entry.impl.suggest !== 'function'
    ) {
      continue
    }
    const limit =
      affinity === 'primary'
        ? Math.min(requestedLimit ?? OMNIBOX_PRIMARY_PROVIDER_LIMIT, OMNIBOX_PRIMARY_PROVIDER_LIMIT)
        : Math.min(requestedLimit ?? OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN, OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN)
    scheduledProviders.push({ entry, affinity, limit })
  }

  const providerOutcomes = await Promise.all(
    scheduledProviders.map(async ({ entry, affinity, limit }): Promise<ProviderInvocationOutcome> => {
      const suggestQuery: PluginSearchSuggestQuery = {
        limit,
        ...(input.locale !== undefined ? { locale: input.locale } : {}),
        ...(surface.conversationId !== undefined ? { conversationId: surface.conversationId } : {}),
        surface,
      }
      return {
        pluginId: entry.pluginId,
        affinity,
        limit,
        outcome: await invokeProviderWithTimeout(
          entry.pluginId,
          (signal) => entry.impl.suggest!(suggestQuery, signal),
          options.signal,
          timeoutMs,
        ),
      }
    }),
  )

  const { items: sortedItems, failedPlugins } = collectAndSortPluginHits(providerOutcomes, redact)
  const items = sortedItems.length > totalLimit ? sortedItems.slice(0, totalLimit) : sortedItems

  return {
    surface,
    items,
    ...(failedPlugins.length > 0 ? { failedPlugins } : {}),
  }
}
