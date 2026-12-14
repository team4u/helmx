/**
 * Pure zero-DOM query parser, prefix router, unified context-affinity scorer,
 * tiered bilingual + acronym + fuzzy matcher, highlight slicer, and layered
 * Escape / Tab-cycle helpers for Omnibox.
 *
 * Single matching engine: domain modules NEVER write custom matchers.
 */
import {
  splitSearchTerms,
  type OmniboxContextMatch,
  type OmniboxSurfaceContext,
} from '@helmx/protocol/browser'
import { findPinyinHighlightSpans, matchChinesePinyin } from './pinyin.js'
import {
  OMNIBOX_SCOPES,
  type HighlightSegment,
  type OmniboxEscapeAction,
  type OmniboxItem,
  type OmniboxPrefixMode,
  type OmniboxScope,
  type ParsedOmniboxQuery,
  type SearchHighlightSpan,
} from './types.js'

const MAX_FALLBACK_HIGHLIGHT_MATCHES_PER_TOKEN = 32

/** Bounded context-affinity score bonuses applied ONLY within non-exact tiers (never overpower Tier 0 Top Hit). */
export const OMNIBOX_PRIMARY_AFFINITY_BONUS = 60
export const OMNIBOX_DOMAIN_AFFINITY_BONUS = 30
/** Bounded open-tab working-set bonus applied ONLY within non-exact tiers (never overpower Tier 0 or higher match tiers). */
export const OMNIBOX_OPEN_TAB_BONUS_MAX = 45
export const OMNIBOX_OPEN_TAB_BONUS_MIN = 25

export function computeOpenTabBonus(mruRank: number | undefined): number {
  if (mruRank === undefined || mruRank < 0) return 0
  return Math.max(OMNIBOX_OPEN_TAB_BONUS_MIN, OMNIBOX_OPEN_TAB_BONUS_MAX - mruRank * 2)
}

export type OmniboxAffinityLevel = OmniboxContextMatch | 'none'

const SETTING_INTENT_TOKENS: ReadonlySet<string> = new Set([
  'setting',
  'settings',
  'config',
  'configure',
  'configuration',
  'edit',
  'manage',
  '设置',
  '配置',
  '编辑',
  '管理',
])

const WORD_SEPARATOR_RE = /[\s\-_/:.&()[\]{},·]+/

export interface OmniboxMatchResult {
  score: number
  tier: 0 | 1 | 2 | 3
  isExactTopHit: boolean
  titleHighlights: SearchHighlightSpan[]
  subtitleHighlights?: SearchHighlightSpan[]
  matchedModelName?: string
}

function fieldMatchesToken(rawFields: ReadonlyArray<string>, lowerFields: ReadonlyArray<string>, tok: string): boolean {
  if (lowerFields.some((field) => field.includes(tok))) return true
  if (tok.length >= 2 && /^[a-z0-9]+$/.test(tok)) {
    for (const raw of rawFields) {
      if (matchWordInitialAcronym(raw, tok) !== null) return true
      if (matchChinesePinyin(raw, tok) !== null) return true
    }
  }
  return false
}

function computeTitleSpansWithPinyin(title: string, searchText: string, tokens: ReadonlyArray<string>): SearchHighlightSpan[] {
  const literal = findQueryTokenRanges(title, searchText)
  const pinyin = findPinyinHighlightSpans(title, tokens)
  return normalizeHighlightSpans(title.length, [...literal, ...pinyin])
}

function computeSubtitleSpans(item: OmniboxItem, searchText: string, tokens: ReadonlyArray<string>): SearchHighlightSpan[] | undefined {
  if (item.kind === 'message' || item.subtitle === undefined || item.subtitle === '') return undefined
  const literal = findQueryTokenRanges(item.subtitle, searchText)
  const pinyin = findPinyinHighlightSpans(item.subtitle, tokens)
  const spans = normalizeHighlightSpans(item.subtitle.length, [...literal, ...pinyin])
  return spans.length > 0 ? spans : undefined
}

const sameDefined = <T>(a: T | undefined, b: T | undefined): boolean =>
  a !== undefined && b !== undefined && a === b

/**
 * Pure, zero-plugin-ID-hardcoded affinity evaluator against the active surface.
 * Uses only backend-stamped `item.contextMatch` and declarative `item.affinity`.
 */
export function computeItemSurfaceAffinity(
  item: OmniboxItem,
  activeSurface: OmniboxSurfaceContext | undefined,
): OmniboxAffinityLevel {
  if (item.contextMatch !== undefined) return item.contextMatch
  const aff = activeSurface !== undefined ? item.affinity : undefined
  if (activeSurface === undefined || aff === undefined) return 'none'

  const kind = activeSurface.kind
  const declaresKind = aff.surfaces?.includes(kind) === true
  const rejectsKind = aff.surfaces !== undefined && !declaresKind

  switch (kind) {
    case 'screen': {
      if (rejectsKind) return 'none'
      if (aff.pluginId !== undefined) {
        if (sameDefined(aff.pluginId, activeSurface.pluginId)) {
          if (aff.screenIds !== undefined && aff.screenIds.length > 0) {
            return activeSurface.screenId !== undefined && aff.screenIds.includes(activeSurface.screenId)
              ? 'primary'
              : 'none'
          }
          if (aff.screenId !== undefined) {
            return aff.screenId === activeSurface.screenId ? 'primary' : 'domain'
          }
          return 'primary'
        }
        if (item.kind === 'command' && declaresKind && aff.screenId === undefined && aff.screenIds === undefined) {
          return 'domain'
        }
        return 'none'
      }
      if (!declaresKind) return 'none'
      if (aff.screenIds !== undefined && aff.screenIds.length > 0) {
        return activeSurface.screenId !== undefined && aff.screenIds.includes(activeSurface.screenId)
          ? 'domain'
          : 'none'
      }
      return 'domain'
    }
    case 'plugins': {
      if (rejectsKind) return 'none'
      if (sameDefined(activeSurface.pluginId, aff.pluginId) || sameDefined(activeSurface.entityId, aff.entityId)) {
        return 'primary'
      }
      return declaresKind ? 'domain' : 'none'
    }
    case 'conversation': {
      if (aff.conversationId !== undefined) {
        return sameDefined(aff.conversationId, activeSurface.conversationId) ? 'primary' : 'none'
      }
      if (!declaresKind) return 'none'
      if (aff.profileId !== undefined && activeSurface.profileId !== undefined) {
        return aff.profileId === activeSurface.profileId ? 'domain' : 'none'
      }
      return 'domain'
    }
    case 'agent': {
      if (sameDefined(activeSurface.profileId, aff.profileId)) {
        return declaresKind ? 'primary' : 'domain'
      }
      return declaresKind && aff.profileId === undefined ? 'domain' : 'none'
    }
    case 'overview':
    case 'profiles':
    case 'models':
    case 'skills':
    case 'nodes': {
      if (rejectsKind) return 'none'
      if (sameDefined(activeSurface.entityId, aff.entityId)) return 'primary'
      if (kind === 'profiles' && sameDefined(activeSurface.profileId, aff.profileId)) return 'primary'
      return declaresKind ? 'domain' : 'none'
    }
  }
}

export function computeAffinityBonus(affinity: OmniboxAffinityLevel): number {
  return affinity === 'primary'
    ? OMNIBOX_PRIMARY_AFFINITY_BONUS
    : affinity === 'domain'
      ? OMNIBOX_DOMAIN_AFFINITY_BONUS
      : 0
}

export function affinityRank(affinity: OmniboxAffinityLevel): 0 | 1 | 2 {
  return affinity === 'primary' ? 2 : affinity === 'domain' ? 1 : 0
}

export function tokenizeOmniboxQuery(query: string): string[] {
  return splitSearchTerms(query).map((term) => term.toLowerCase())
}

export function parsePositiveIntStrict(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Parses raw omnibox input with ONLY `>` (commands) and `#` (conversations) prefix routing.
 * Deliberately never hijacks `:` or `@` so plugin IDs (`builtin:triggers`, `core:host`) and
 * node/mention queries search literally.
 */
export function parseOmniboxQuery(raw: string, selectedScope: OmniboxScope): ParsedOmniboxQuery {
  const trimmed = raw.trim()
  let prefixMode: OmniboxPrefixMode = null
  let effectiveScope: OmniboxScope = selectedScope
  let searchText = trimmed

  if (trimmed.startsWith('>')) {
    prefixMode = '>'
    effectiveScope = 'commands'
    searchText = trimmed.slice(1).trim()
  } else if (trimmed.startsWith('#')) {
    prefixMode = '#'
    effectiveScope = 'conversations'
    searchText = trimmed.slice(1).trim()
  }

  const exactConversationId =
    prefixMode === '#' && !/\s/.test(trimmed) ? parsePositiveIntStrict(trimmed.slice(1)) : null
  const numericId = prefixMode === null ? parsePositiveIntStrict(trimmed) : null
  const searchLower = searchText.toLowerCase()
  const tokens = tokenizeOmniboxQuery(searchText)

  return {
    raw,
    trimmed,
    prefixMode,
    effectiveScope,
    searchText,
    searchLower,
    tokens,
    exactConversationId,
    numericId,
    hasSettingIntent: tokens.some((tok) => SETTING_INTENT_TOKENS.has(tok)),
  }
}

export function resolveNextOmniboxScope(
  current: OmniboxScope,
  delta: 1 | -1,
  availableScopes: ReadonlyArray<OmniboxScope> = OMNIBOX_SCOPES,
): OmniboxScope {
  const list = availableScopes.length > 0 ? availableScopes : OMNIBOX_SCOPES
  const idx = list.indexOf(current)
  return list[((idx === -1 ? 0 : idx) + delta + list.length) % list.length]!
}

export function resolveOmniboxEscapeAction(state: {
  isComposing: boolean
  isRenaming?: boolean
  hasPreview: boolean
  query: string
  contextOnly?: boolean
  scope: OmniboxScope
  homeScope?: OmniboxScope
}): OmniboxEscapeAction {
  if (state.isComposing) return 'ignore-ime'
  if (state.isRenaming === true) return 'cancel-rename'
  if (state.hasPreview) return 'close-preview'
  if (state.query !== '') return 'clear-query'
  if (state.contextOnly === true) return 'clear-context-only'
  const homeScope = state.homeScope ?? 'all'
  if (state.scope !== homeScope) return 'reset-scope'
  return 'close-modal'
}

export function normalizeHighlightSpans(
  textLength: number,
  spans: ReadonlyArray<SearchHighlightSpan>,
): SearchHighlightSpan[] {
  if (textLength <= 0 || spans.length === 0) return []
  const valid = spans
    .filter(
      (s) =>
        Number.isInteger(s.start) &&
        Number.isInteger(s.end) &&
        s.start >= 0 &&
        s.end <= textLength &&
        s.start < s.end,
    )
    .map((s) => ({ start: s.start, end: s.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: SearchHighlightSpan[] = []
  for (const span of valid) {
    const prev = merged[merged.length - 1]
    if (prev !== undefined && span.start <= prev.end) {
      if (span.end > prev.end) prev.end = span.end
    } else {
      merged.push(span)
    }
  }
  return merged
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function findQueryTokenRanges(text: string, query: string): SearchHighlightSpan[] {
  if (text === '') return []
  const rawTokens = splitSearchTerms(query)
  if (rawTokens.length === 0) return []

  const seenLower = new Set<string>()
  const uniqueTokens: string[] = []
  for (const tok of rawTokens) {
    const lower = tok.toLowerCase()
    if (seenLower.has(lower)) continue
    seenLower.add(lower)
    uniqueTokens.push(tok)
  }
  uniqueTokens.sort((a, b) => b.length - a.length)

  const spans: SearchHighlightSpan[] = []
  for (const tok of uniqueTokens) {
    const re = new RegExp(escapeRegExp(tok), 'gi')
    let count = 0
    for (let match = re.exec(text); match !== null; match = re.exec(text)) {
      if (match[0].length === 0) break
      spans.push({ start: match.index, end: match.index + match[0].length })
      if (++count >= MAX_FALLBACK_HIGHLIGHT_MATCHES_PER_TOKEN) break
    }
  }
  return normalizeHighlightSpans(text.length, spans)
}

export function splitTextByHighlightRanges(
  text: string,
  spans: ReadonlyArray<SearchHighlightSpan>,
): HighlightSegment[] {
  if (text === '') return []
  const normalized = normalizeHighlightSpans(text.length, spans)
  if (normalized.length === 0) return [{ text, highlighted: false }]
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const span of normalized) {
    if (span.start > cursor) {
      segments.push({ text: text.slice(cursor, span.start), highlighted: false })
    }
    segments.push({ text: text.slice(span.start, span.end), highlighted: true })
    cursor = span.end
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), highlighted: false })
  return segments
}

function resolveHighlightSegments(
  text: string,
  highlights: ReadonlyArray<SearchHighlightSpan> | undefined,
  query: string,
): HighlightSegment[] {
  return splitTextByHighlightRanges(
    text,
    highlights !== undefined ? highlights : findQueryTokenRanges(text, query),
  )
}

/**
 * Resolves snippet highlight segments honestly:
 * - When `highlights` is provided (including `[]`), trusts backend UTF-16 ranges verbatim.
 * - When `highlights` is `undefined`, falls back to case-insensitive literal token matching.
 */
export function resolveSnippetHighlightSegments(
  snippet: string,
  highlights: ReadonlyArray<SearchHighlightSpan> | undefined,
  query: string,
): HighlightSegment[] {
  return resolveHighlightSegments(snippet, highlights, query)
}

export function resolveTitleHighlightSegments(
  title: string,
  titleHighlights: ReadonlyArray<SearchHighlightSpan> | undefined,
  query: string,
): HighlightSegment[] {
  if (titleHighlights !== undefined) {
    return splitTextByHighlightRanges(title, titleHighlights)
  }
  const tokens = splitSearchTerms(query)
  const literal = findQueryTokenRanges(title, query)
  const pinyin = findPinyinHighlightSpans(title, tokens)
  return splitTextByHighlightRanges(title, normalizeHighlightSpans(title.length, [...literal, ...pinyin]))
}

export function resolveSubtitleHighlightSegments(
  subtitle: string,
  subtitleHighlights: ReadonlyArray<SearchHighlightSpan> | undefined,
  query: string,
): HighlightSegment[] {
  if (subtitleHighlights !== undefined) {
    return splitTextByHighlightRanges(subtitle, subtitleHighlights)
  }
  const tokens = splitSearchTerms(query)
  const literal = findQueryTokenRanges(subtitle, query)
  const pinyin = findPinyinHighlightSpans(subtitle, tokens)
  return splitTextByHighlightRanges(subtitle, normalizeHighlightSpans(subtitle.length, [...literal, ...pinyin]))
}

interface WordInitial {
  char: string
  index: number
}

/** Extracts word-initial characters and their UTF-16 offsets (splitting on punctuation/whitespace and camelCase). */
export function extractWordInitials(text: string): WordInitial[] {
  const initials: WordInitial[] = []
  let atBoundary = true
  let prevWasLower = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (WORD_SEPARATOR_RE.test(ch)) {
      atBoundary = true
      prevWasLower = false
      continue
    }
    const isUpper = ch >= 'A' && ch <= 'Z'
    const isLower = ch >= 'a' && ch <= 'z'
    if (atBoundary || (isUpper && prevWasLower)) {
      initials.push({ char: ch.toLowerCase(), index: i })
      atBoundary = false
    }
    prevWasLower = isLower
  }
  return initials
}

/**
 * Matches a compact alphanumeric query against word initials (e.g. `pf` -> `port-forward`,
 * `md` -> `models/defaults`). Returns exact UTF-16 spans on `text`, or null if no match.
 */
export function matchWordInitialAcronym(
  text: string,
  queryLower: string,
): { exact: boolean; spans: SearchHighlightSpan[] } | null {
  if (queryLower.length < 2 || !/^[a-z0-9]+$/.test(queryLower)) return null
  const initials = extractWordInitials(text)
  if (initials.length < queryLower.length) return null
  const initialStr = initials.map((item) => item.char).join('')
  if (!initialStr.startsWith(queryLower)) return null
  return {
    exact: initialStr.length === queryLower.length,
    spans: normalizeHighlightSpans(
      text.length,
      initials.slice(0, queryLower.length).map((item) => ({ start: item.index, end: item.index + 1 })),
    ),
  }
}

/**
 * Compact ordered subsequence match on `text` with boundary quality checks so
 * scattered unrelated characters never pollute search results.
 */
export function matchFuzzySubsequence(
  text: string,
  queryLower: string,
): { spans: SearchHighlightSpan[]; score: number } | null {
  if (queryLower.length < 2 || /\s/.test(queryLower)) return null
  const lower = text.toLowerCase()
  const positions: number[] = []
  let cursor = 0
  let boundaryHits = 0
  let consecutiveBonus = 0

  for (let qi = 0; qi < queryLower.length; qi += 1) {
    const target = queryLower[qi]!
    let found = -1
    let firstInterior = -1
    for (let i = cursor; i < lower.length; i += 1) {
      if (lower[i] !== target) continue
      const isBoundary =
        i === 0 || WORD_SEPARATOR_RE.test(text[i - 1]!) || (text[i]! >= 'A' && text[i]! <= 'Z')
      if (isBoundary) {
        found = i
        boundaryHits += 1
        break
      }
      if (firstInterior === -1) firstInterior = i
    }
    if (found === -1) found = firstInterior
    if (found === -1) return null
    if (positions.length > 0 && found === positions[positions.length - 1]! + 1) {
      consecutiveBonus += 1
    }
    positions.push(found)
    cursor = found + 1
  }

  const spanLen = positions[positions.length - 1]! - positions[0]! + 1
  if (spanLen > queryLower.length * 3 + 4) return null
  if (boundaryHits === 0 && consecutiveBonus < queryLower.length - 1) return null

  const compactness = Math.max(0, 40 - (spanLen - queryLower.length) * 4)
  return {
    spans: normalizeHighlightSpans(
      text.length,
      positions.map((pos) => ({ start: pos, end: pos + 1 })),
    ),
    score: Math.min(520, 400 + compactness + boundaryHits * 18 + consecutiveBonus * 10),
  }
}

function findMatchedProviderModel(item: OmniboxItem, tokens: ReadonlyArray<string>): string | undefined {
  const models = item.providerModels
  if (!models || models.length === 0 || tokens.length === 0) return undefined
  const match =
    models.find((m) => {
      const id = m.id.toLowerCase()
      const name = m.name.toLowerCase()
      return tokens.every((tok) => id.includes(tok) || name.includes(tok))
    }) ??
    models.find((m) => {
      const id = m.id.toLowerCase()
      const name = m.name.toLowerCase()
      return tokens.some((tok) => tok.length >= 2 && (id.includes(tok) || name.includes(tok)))
    })
  return match ? match.name || match.id : undefined
}

function makeMatch(
  score: number,
  tier: 0 | 1 | 2 | 3,
  titleHighlights: SearchHighlightSpan[],
  matchedModelName?: string,
  subtitleHighlights?: SearchHighlightSpan[],
): OmniboxMatchResult {
  return {
    score,
    tier,
    isExactTopHit: tier === 0,
    titleHighlights,
    ...(subtitleHighlights !== undefined && subtitleHighlights.length > 0 ? { subtitleHighlights } : {}),
    ...(matchedModelName !== undefined ? { matchedModelName } : {}),
  }
}

function scoreConversationItem(
  item: OmniboxItem,
  parsed: ParsedOmniboxQuery,
  totalBonus: number,
): OmniboxMatchResult | null {
  const conv = item.conv
  if (!conv) return null

  // Strict `#123` pin: match ONLY the exact conversation ID, never `#4` -> `#40`
  if (parsed.exactConversationId !== null) {
    return conv.id === parsed.exactConversationId ? makeMatch(1000, 0, []) : null
  }
  if (parsed.tokens.length === 0) return makeMatch(500 + totalBonus, 2, [])

  const titleLower = conv.title.toLowerCase()
  const displayLower = item.title.toLowerCase()
  const profileLower = conv.profileId.toLowerCase()
  const idPlain = String(conv.id)
  const idWithHash = `#${conv.id}`
  const extraRaw = item.searchTerms.aliases ?? []
  const extraAliases = extraRaw.map((a) => a.toLowerCase())
  const primaryRaw = [item.title, ...(conv.title !== '' ? [conv.title] : [])]
  const matchLower = parsed.tokens.length === 1 ? parsed.tokens[0]! : parsed.searchLower
  const subSpans = computeSubtitleSpans(item, parsed.searchText, parsed.tokens)

  if (parsed.numericId !== null && conv.id === parsed.numericId) {
    return makeMatch(990, 0, computeTitleSpansWithPinyin(item.title, parsed.searchText, parsed.tokens), undefined, subSpans)
  }

  let allLiteral = true
  for (const tok of parsed.tokens) {
    if (/^#\d+$/.test(tok)) {
      if (idWithHash !== tok && !titleLower.includes(tok)) return null
    } else if (/^\d+$/.test(tok)) {
      if (idPlain !== tok && !titleLower.includes(tok) && !profileLower.includes(tok)) return null
    } else {
      const litHit =
        titleLower.includes(tok) ||
        displayLower.includes(tok) ||
        profileLower.includes(tok) ||
        extraAliases.some((a) => a.includes(tok))
      if (!litHit) {
        allLiteral = false
        const pinyinOrAcronym =
          fieldMatchesToken(primaryRaw, [titleLower, displayLower], tok) ||
          fieldMatchesToken([conv.profileId, ...extraRaw], [profileLower, ...extraAliases], tok)
        if (!pinyinOrAcronym) {
          if (parsed.tokens.length === 1) {
            const fuzzy = matchFuzzySubsequence(item.title, tok)
            if (fuzzy !== null) {
              return makeMatch(fuzzy.score + totalBonus, 3, fuzzy.spans, undefined, subSpans)
            }
          }
          return null
        }
      }
    }
  }

  const titleSpans = computeTitleSpansWithPinyin(item.title, parsed.searchText, parsed.tokens)
  if (allLiteral && titleLower === matchLower) return makeMatch(980, 0, titleSpans, undefined, subSpans)
  if (allLiteral && titleLower.startsWith(matchLower)) {
    return makeMatch(900 + totalBonus, 1, titleSpans, undefined, subSpans)
  }

  if (parsed.tokens.length === 1) {
    const acronym = matchWordInitialAcronym(item.title, matchLower)
    if (acronym !== null) {
      return makeMatch((acronym.exact ? 875 : 845) + totalBonus, 1, acronym.spans, undefined, subSpans)
    }
    const pinyin = matchChinesePinyin(item.title, matchLower)
    if (pinyin !== null) {
      return makeMatch(pinyin.score + totalBonus, pinyin.tier, pinyin.spans, undefined, subSpans)
    }
  }

  const base = parsed.tokens.every((tok) => fieldMatchesToken(primaryRaw, [titleLower, displayLower], tok))
    ? allLiteral
      ? 760
      : 720
    : allLiteral
      ? 620
      : 600
  return makeMatch(base + totalBonus, 2, titleSpans, undefined, subSpans)
}

export function scoreOmniboxItem(
  item: OmniboxItem,
  parsed: ParsedOmniboxQuery,
  frecencyBonus = 0,
  affinityBonus = 0,
  openTabBonus = 0,
): OmniboxMatchResult | null {
  const totalBonus = frecencyBonus + affinityBonus + openTabBonus
  if (item.kind === 'conversation' && item.conv !== undefined) {
    return scoreConversationItem(item, parsed, totalBonus)
  }

  if (parsed.exactConversationId !== null) {
    return item.kind === 'tab' && item.conv?.id === parsed.exactConversationId
      ? makeMatch(1000, 0, [])
      : null
  }

  const { searchText, searchLower, tokens } = parsed
  if (tokens.length === 0) return makeMatch(500 + totalBonus, 2, [])
  const matchLower = tokens.length === 1 ? tokens[0]! : searchLower

  const primaryRaw = item.searchTerms.primary.filter((s) => s.trim() !== '')
  const primaryLower = primaryRaw.map((s) => s.toLowerCase())
  const breadcrumbRaw = (item.searchTerms.breadcrumb ?? []).filter((s) => s.trim() !== '')
  const breadcrumbLower = breadcrumbRaw.map((s) => s.toLowerCase())
  const aliasesRaw = (item.searchTerms.aliases ?? []).filter((s) => s.trim() !== '')
  const aliasesLower = aliasesRaw.map((s) => s.toLowerCase())
  const exactTokensRaw = (item.searchTerms.exactTokens ?? []).filter((s) => s.trim() !== '')
  const exactTokensLower = exactTokensRaw.map((s) => s.toLowerCase())
  const matchedModel = findMatchedProviderModel(item, tokens)
  const titleSpans = () => computeTitleSpansWithPinyin(item.title, searchText, tokens)
  const subSpans = computeSubtitleSpans(item, searchText, tokens)

  // Tier 0: Exact canonical token or exact primary title (intentionally omits bonuses)
  if (exactTokensLower.includes(matchLower)) return makeMatch(1000, 0, titleSpans(), matchedModel, subSpans)
  if (primaryLower.includes(matchLower)) return makeMatch(980, 0, titleSpans(), matchedModel, subSpans)

  // Tier 1a: Prefix match on primary title / any locale primary / exactToken
  const displayLower = item.title.toLowerCase()
  if (displayLower.startsWith(matchLower)) {
    return makeMatch(
      920 + totalBonus,
      1,
      [{ start: 0, end: Math.min(item.title.length, matchLower.length) }],
      matchedModel,
      subSpans,
    )
  }
  if (
    primaryLower.some((p) => p.startsWith(matchLower)) ||
    exactTokensLower.some((e) => e.startsWith(matchLower))
  ) {
    return makeMatch(890 + totalBonus, 1, titleSpans(), matchedModel, subSpans)
  }

  // Tier 1b: Word-initial acronym & Chinese Pinyin match (`pf` -> `port-forward`, `gzl` -> `工作流`)
  if (tokens.length === 1) {
    const displayAcronym = matchWordInitialAcronym(item.title, matchLower)
    if (displayAcronym !== null) {
      return makeMatch(
        (displayAcronym.exact ? 875 : 845) + totalBonus,
        1,
        displayAcronym.spans,
        matchedModel,
        subSpans,
      )
    }
    const displayPinyin = matchChinesePinyin(item.title, matchLower)
    if (displayPinyin !== null && displayPinyin.tier === 1) {
      return makeMatch(displayPinyin.score + totalBonus, 1, displayPinyin.spans, matchedModel, subSpans)
    }
    for (const candidate of [
      ...primaryRaw,
      ...exactTokensRaw,
      ...aliasesRaw,
    ]) {
      const acronym = matchWordInitialAcronym(candidate, matchLower)
      if (acronym !== null) {
        return makeMatch((acronym.exact ? 855 : 825) + totalBonus, 1, titleSpans(), matchedModel, subSpans)
      }
      const py = matchChinesePinyin(candidate, matchLower)
      if (py !== null && py.tier === 1) {
        return makeMatch((py.score - 15) + totalBonus, 1, titleSpans(), matchedModel, subSpans)
      }
    }
  }

  // Tier 2: Multi-token AND substring + Pinyin matching across weighted fields
  const allRawFields = [...primaryRaw, ...exactTokensRaw, ...breadcrumbRaw, ...aliasesRaw]
  const allFields = [...primaryLower, ...exactTokensLower, ...breadcrumbLower, ...aliasesLower]
  if (tokens.every((tok) => fieldMatchesToken(allRawFields, allFields, tok))) {
    const anyIn = (rawList: ReadonlyArray<string>, lowerList: ReadonlyArray<string>, tok: string) =>
      fieldMatchesToken(rawList, lowerList, tok)
    let baseScore = 620
    if (tokens.every((tok) => fieldMatchesToken([item.title], [displayLower], tok))) {
      baseScore = displayLower.startsWith(tokens[0]!) ? 780 : 760
    } else if (tokens.every((tok) => anyIn(primaryRaw, primaryLower, tok))) {
      baseScore = 740
    } else if (
      tokens.every(
        (tok) =>
          anyIn(primaryRaw, primaryLower, tok) ||
          anyIn(exactTokensRaw, exactTokensLower, tok) ||
          anyIn(breadcrumbRaw, breadcrumbLower, tok),
      )
    ) {
      baseScore = 690
    } else if (
      tokens.some(
        (tok) =>
          anyIn(primaryRaw, primaryLower, tok) ||
          anyIn(exactTokensRaw, exactTokensLower, tok),
      )
    ) {
      baseScore = 650
    }
    return makeMatch(baseScore + totalBonus, 2, titleSpans(), matchedModel, subSpans)
  }

  // Tier 3: Compact ordered fuzzy subsequence & Pinyin fuzzy on primary titles / exactTokens (single-token only)
  if (tokens.length === 1) {
    const displayFuzzy = matchFuzzySubsequence(item.title, matchLower)
    if (displayFuzzy !== null) {
      return makeMatch(displayFuzzy.score + totalBonus, 3, displayFuzzy.spans, matchedModel, subSpans)
    }
    const displayPinyinFuzzy = matchChinesePinyin(item.title, matchLower)
    if (displayPinyinFuzzy !== null) {
      return makeMatch(displayPinyinFuzzy.score + totalBonus, 3, displayPinyinFuzzy.spans, matchedModel, subSpans)
    }
    for (const candidate of [...primaryRaw, ...exactTokensRaw]) {
      const fuzzy = matchFuzzySubsequence(candidate, matchLower)
      if (fuzzy !== null) {
        return makeMatch(Math.max(400, fuzzy.score - 20) + totalBonus, 3, [], matchedModel, subSpans)
      }
      const py = matchChinesePinyin(candidate, matchLower)
      if (py !== null) {
        return makeMatch(Math.max(400, py.score - 20) + totalBonus, 3, [], matchedModel, subSpans)
      }
    }
  }

  return null
}
