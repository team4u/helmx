import { splitSearchTerms, type OmniboxContextMatch, type OmniboxSurfaceContext } from '@helmx/protocol/browser'
import { findPinyinHighlightSpans, matchChinesePinyin } from './pinyin.js'
import {
  OMNIBOX_SCOPES, type HighlightSegment, type OmniboxEscapeAction, type OmniboxItem,
  type OmniboxPrefixMode, type OmniboxScope, type ParsedOmniboxQuery, type SearchHighlightSpan,
} from './types.js'

const MAX_FALLBACK_HIGHLIGHT_MATCHES_PER_TOKEN = 32
export const OMNIBOX_PRIMARY_AFFINITY_BONUS = 60
export const OMNIBOX_DOMAIN_AFFINITY_BONUS = 30
export const OMNIBOX_OPEN_TAB_BONUS_MAX = 45
export const OMNIBOX_OPEN_TAB_BONUS_MIN = 25

export type OmniboxAffinityLevel = OmniboxContextMatch | 'none'

const SETTING_INTENT_TOKENS: ReadonlySet<string> = new Set([
  'setting', 'settings', 'config', 'configure', 'configuration', 'edit', 'manage', '设置', '配置', '编辑', '管理',
])
const WORD_SEPARATOR_RE = /[\s\-_/:.&()[\]{},·]+/
const ALNUM_RE = /^[a-z0-9]+$/

export interface OmniboxMatchResult {
  score: number
  tier: 0 | 1 | 2 | 3
  isExactTopHit: boolean
  titleHighlights: SearchHighlightSpan[]
  subtitleHighlights?: SearchHighlightSpan[]
  matchedModelName?: string
}

export function computeOpenTabBonus(mruRank: number | undefined): number {
  return mruRank === undefined || mruRank < 0 ? 0 : Math.max(OMNIBOX_OPEN_TAB_BONUS_MIN, OMNIBOX_OPEN_TAB_BONUS_MAX - mruRank * 2)
}

function fieldMatchesToken(rawFields: ReadonlyArray<string>, lowerFields: ReadonlyArray<string>, tok: string): boolean {
  if (lowerFields.some((f) => f.includes(tok))) return true
  if (tok.length >= 2 && ALNUM_RE.test(tok)) {
    for (const raw of rawFields) {
      if (matchWordInitialAcronym(raw, tok) !== null || matchChinesePinyin(raw, tok) !== null) return true
    }
  }
  return false
}

function computeSpansWithPinyin(text: string, searchText: string, tokens: ReadonlyArray<string>): SearchHighlightSpan[] {
  return normalizeHighlightSpans(text.length, [...findQueryTokenRanges(text, searchText), ...findPinyinHighlightSpans(text, tokens)])
}

function computeSubtitleSpans(item: OmniboxItem, searchText: string, tokens: ReadonlyArray<string>): SearchHighlightSpan[] | undefined {
  if (item.kind === 'message' || !item.subtitle) return undefined
  const spans = computeSpansWithPinyin(item.subtitle, searchText, tokens)
  return spans.length > 0 ? spans : undefined
}

const sameDefined = <T>(a: T | undefined, b: T | undefined): boolean => a !== undefined && b !== undefined && a === b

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
          if (aff.screenIds?.length) return activeSurface.screenId !== undefined && aff.screenIds.includes(activeSurface.screenId) ? 'primary' : 'none'
          if (aff.screenId !== undefined) return aff.screenId === activeSurface.screenId ? 'primary' : 'domain'
          return 'primary'
        }
        return item.kind === 'command' && declaresKind && aff.screenId === undefined && aff.screenIds === undefined ? 'domain' : 'none'
      }
      if (!declaresKind) return 'none'
      if (aff.screenIds?.length) return activeSurface.screenId !== undefined && aff.screenIds.includes(activeSurface.screenId) ? 'domain' : 'none'
      return 'domain'
    }
    case 'plugins':
      if (rejectsKind) return 'none'
      return sameDefined(activeSurface.pluginId, aff.pluginId) || sameDefined(activeSurface.entityId, aff.entityId) ? 'primary' : declaresKind ? 'domain' : 'none'
    case 'conversation':
      if (aff.conversationId !== undefined) return sameDefined(aff.conversationId, activeSurface.conversationId) ? 'primary' : 'none'
      if (!declaresKind) return 'none'
      if (aff.profileId !== undefined && activeSurface.profileId !== undefined) return aff.profileId === activeSurface.profileId ? 'domain' : 'none'
      return 'domain'
    case 'agent':
      if (sameDefined(activeSurface.profileId, aff.profileId)) return declaresKind ? 'primary' : 'domain'
      return declaresKind && aff.profileId === undefined ? 'domain' : 'none'
    case 'group':
    case 'assistant':
    case 'overview':
    case 'profiles':
    case 'models':
    case 'skills':
    case 'nodes':
      if (rejectsKind) return 'none'
      if (sameDefined(activeSurface.entityId, aff.entityId) || (kind === 'profiles' && sameDefined(activeSurface.profileId, aff.profileId))) return 'primary'
      return declaresKind ? 'domain' : 'none'
  }
}

export function computeAffinityBonus(affinity: OmniboxAffinityLevel): number {
  return affinity === 'primary' ? OMNIBOX_PRIMARY_AFFINITY_BONUS : affinity === 'domain' ? OMNIBOX_DOMAIN_AFFINITY_BONUS : 0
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

export function parseOmniboxQuery(raw: string, selectedScope: OmniboxScope): ParsedOmniboxQuery {
  const trimmed = raw.trim()
  let prefixMode: OmniboxPrefixMode = null
  let effectiveScope: OmniboxScope = selectedScope
  let searchText = trimmed
  if (trimmed.startsWith('>')) { prefixMode = '>'; effectiveScope = 'commands'; searchText = trimmed.slice(1).trim() }
  else if (trimmed.startsWith('#')) { prefixMode = '#'; effectiveScope = 'conversations'; searchText = trimmed.slice(1).trim() }
  const tokens = tokenizeOmniboxQuery(searchText)
  return {
    raw,
    trimmed,
    prefixMode,
    effectiveScope,
    searchText,
    searchLower: searchText.toLowerCase(),
    tokens,
    exactConversationId: prefixMode === '#' && !/\s/.test(trimmed) ? parsePositiveIntStrict(trimmed.slice(1)) : null,
    numericId: prefixMode === null ? parsePositiveIntStrict(trimmed) : null,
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
  return state.scope !== (state.homeScope ?? 'all') ? 'reset-scope' : 'close-modal'
}

export function normalizeHighlightSpans(textLength: number, spans: ReadonlyArray<SearchHighlightSpan>): SearchHighlightSpan[] {
  if (textLength <= 0 || spans.length === 0) return []
  const valid = spans
    .filter((s) => Number.isInteger(s.start) && Number.isInteger(s.end) && s.start >= 0 && s.end <= textLength && s.start < s.end)
    .map((s) => ({ start: s.start, end: s.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: SearchHighlightSpan[] = []
  for (const span of valid) {
    const prev = merged[merged.length - 1]
    if (prev !== undefined && span.start <= prev.end) prev.end = Math.max(prev.end, span.end)
    else merged.push(span)
  }
  return merged
}

export function findQueryTokenRanges(text: string, query: string): SearchHighlightSpan[] {
  if (text === '') return []
  const rawTokens = splitSearchTerms(query)
  if (rawTokens.length === 0) return []
  const seenLower = new Set<string>()
  const unique = rawTokens.filter((tok) => {
    const l = tok.toLowerCase()
    if (seenLower.has(l)) return false
    seenLower.add(l)
    return true
  }).sort((a, b) => b.length - a.length)

  const spans: SearchHighlightSpan[] = []
  for (const tok of unique) {
    const re = new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    for (let count = 0, m = re.exec(text); m !== null && m[0].length > 0 && count < MAX_FALLBACK_HIGHLIGHT_MATCHES_PER_TOKEN; m = re.exec(text), count += 1) {
      spans.push({ start: m.index, end: m.index + m[0].length })
    }
  }
  return normalizeHighlightSpans(text.length, spans)
}

export function splitTextByHighlightRanges(text: string, spans: ReadonlyArray<SearchHighlightSpan>): HighlightSegment[] {
  if (text === '') return []
  const normalized = normalizeHighlightSpans(text.length, spans)
  if (normalized.length === 0) return [{ text, highlighted: false }]
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const span of normalized) {
    if (span.start > cursor) segments.push({ text: text.slice(cursor, span.start), highlighted: false })
    segments.push({ text: text.slice(span.start, span.end), highlighted: true })
    cursor = span.end
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), highlighted: false })
  return segments
}

export function resolveSnippetHighlightSegments(
  snippet: string,
  highlights: ReadonlyArray<SearchHighlightSpan> | undefined,
  query: string,
): HighlightSegment[] {
  return splitTextByHighlightRanges(snippet, highlights ?? findQueryTokenRanges(snippet, query))
}

function resolveTextHighlightSegments(
  text: string,
  highlights: ReadonlyArray<SearchHighlightSpan> | undefined,
  query: string,
): HighlightSegment[] {
  return splitTextByHighlightRanges(text, highlights ?? computeSpansWithPinyin(text, query, splitSearchTerms(query)))
}

export const resolveTitleHighlightSegments = resolveTextHighlightSegments
export const resolveSubtitleHighlightSegments = resolveTextHighlightSegments

export function extractWordInitials(text: string): Array<{ char: string; index: number }> {
  const initials: Array<{ char: string; index: number }> = []
  let atBoundary = true
  let prevWasLower = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (WORD_SEPARATOR_RE.test(ch)) { atBoundary = true; prevWasLower = false; continue }
    const isUpper = ch >= 'A' && ch <= 'Z'
    if (atBoundary || (isUpper && prevWasLower)) { initials.push({ char: ch.toLowerCase(), index: i }); atBoundary = false }
    prevWasLower = ch >= 'a' && ch <= 'z'
  }
  return initials
}

export function matchWordInitialAcronym(text: string, queryLower: string): { exact: boolean; spans: SearchHighlightSpan[] } | null {
  if (queryLower.length < 2 || !ALNUM_RE.test(queryLower)) return null
  const initials = extractWordInitials(text)
  if (initials.length < queryLower.length) return null
  const initialStr = initials.map((item) => item.char).join('')
  if (!initialStr.startsWith(queryLower)) return null
  return {
    exact: initialStr.length === queryLower.length,
    spans: normalizeHighlightSpans(text.length, initials.slice(0, queryLower.length).map((item) => ({ start: item.index, end: item.index + 1 }))),
  }
}

export function matchFuzzySubsequence(text: string, queryLower: string): { spans: SearchHighlightSpan[]; score: number } | null {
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
      if (i === 0 || WORD_SEPARATOR_RE.test(text[i - 1]!) || (text[i]! >= 'A' && text[i]! <= 'Z')) { found = i; boundaryHits += 1; break }
      if (firstInterior === -1) firstInterior = i
    }
    if (found === -1) found = firstInterior
    if (found === -1) return null
    if (positions.length > 0 && found === positions[positions.length - 1]! + 1) consecutiveBonus += 1
    positions.push(found)
    cursor = found + 1
  }
  const spanLen = positions[positions.length - 1]! - positions[0]! + 1
  if (spanLen > queryLower.length * 3 + 4 || (boundaryHits === 0 && consecutiveBonus < queryLower.length - 1)) return null
  const compactness = Math.max(0, 40 - (spanLen - queryLower.length) * 4)
  return {
    spans: normalizeHighlightSpans(text.length, positions.map((pos) => ({ start: pos, end: pos + 1 }))),
    score: Math.min(520, 400 + compactness + boundaryHits * 18 + consecutiveBonus * 10),
  }
}

function findMatchedProviderModel(item: OmniboxItem, tokens: ReadonlyArray<string>): string | undefined {
  const models = item.providerModels
  if (!models?.length || tokens.length === 0) return undefined
  const match =
    models.find((m) => { const id = m.id.toLowerCase(), n = m.name.toLowerCase(); return tokens.every((t) => id.includes(t) || n.includes(t)) }) ??
    models.find((m) => { const id = m.id.toLowerCase(), n = m.name.toLowerCase(); return tokens.some((t) => t.length >= 2 && (id.includes(t) || n.includes(t))) })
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
    ...(subtitleHighlights?.length ? { subtitleHighlights } : {}),
    ...(matchedModelName !== undefined ? { matchedModelName } : {}),
  }
}

function scoreConversationItem(item: OmniboxItem, parsed: ParsedOmniboxQuery, totalBonus: number): OmniboxMatchResult | null {
  const conv = item.conv
  if (!conv) return null
  if (parsed.exactConversationId !== null) return conv.id === parsed.exactConversationId ? makeMatch(1000, 0, []) : null
  if (parsed.tokens.length === 0) return makeMatch(500 + totalBonus, 2, [])

  const titleLower = conv.title.toLowerCase()
  const displayLower = item.title.toLowerCase()
  const profileLower = conv.profileId.toLowerCase()
  const idPlain = String(conv.id)
  const idWithHash = `#${conv.id}`
  const extraRaw = item.searchTerms.aliases ?? []
  const extraAliases = extraRaw.map((a) => a.toLowerCase())
  const primaryRaw = conv.title !== '' ? [item.title, conv.title] : [item.title]
  const matchLower = parsed.tokens.length === 1 ? parsed.tokens[0]! : parsed.searchLower
  const subSpans = computeSubtitleSpans(item, parsed.searchText, parsed.tokens)

  if (parsed.numericId !== null && conv.id === parsed.numericId) {
    return makeMatch(990, 0, computeSpansWithPinyin(item.title, parsed.searchText, parsed.tokens), undefined, subSpans)
  }

  let allLiteral = true
  for (const tok of parsed.tokens) {
    if (/^#\d+$/.test(tok)) {
      if (idWithHash !== tok && !titleLower.includes(tok)) return null
    } else if (/^\d+$/.test(tok)) {
      if (idPlain !== tok && !titleLower.includes(tok) && !profileLower.includes(tok)) return null
    } else if (!titleLower.includes(tok) && !displayLower.includes(tok) && !profileLower.includes(tok) && !extraAliases.some((a) => a.includes(tok))) {
      allLiteral = false
      if (!fieldMatchesToken(primaryRaw, [titleLower, displayLower], tok) && !fieldMatchesToken([conv.profileId, ...extraRaw], [profileLower, ...extraAliases], tok)) {
        if (parsed.tokens.length === 1) {
          const fuzzy = matchFuzzySubsequence(item.title, tok)
          if (fuzzy !== null) return makeMatch(fuzzy.score + totalBonus, 3, fuzzy.spans, undefined, subSpans)
        }
        return null
      }
    }
  }

  const titleSpans = computeSpansWithPinyin(item.title, parsed.searchText, parsed.tokens)
  if (allLiteral && titleLower === matchLower) return makeMatch(980, 0, titleSpans, undefined, subSpans)
  if (allLiteral && titleLower.startsWith(matchLower)) return makeMatch(900 + totalBonus, 1, titleSpans, undefined, subSpans)
  if (parsed.tokens.length === 1) {
    const acronym = matchWordInitialAcronym(item.title, matchLower)
    if (acronym !== null) return makeMatch((acronym.exact ? 875 : 845) + totalBonus, 1, acronym.spans, undefined, subSpans)
    const pinyin = matchChinesePinyin(item.title, matchLower)
    if (pinyin !== null) return makeMatch(pinyin.score + totalBonus, pinyin.tier, pinyin.spans, undefined, subSpans)
  }
  const inPrimary = parsed.tokens.every((tok) => fieldMatchesToken(primaryRaw, [titleLower, displayLower], tok))
  const base = inPrimary ? (allLiteral ? 760 : 720) : (allLiteral ? 620 : 600)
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
  if (item.kind === 'conversation' && item.conv !== undefined) return scoreConversationItem(item, parsed, totalBonus)
  if (parsed.exactConversationId !== null) return item.kind === 'tab' && item.conv?.id === parsed.exactConversationId ? makeMatch(1000, 0, []) : null

  const { searchText, searchLower, tokens } = parsed
  if (tokens.length === 0) return makeMatch(500 + totalBonus, 2, [])
  const matchLower = tokens.length === 1 ? tokens[0]! : searchLower

  const nonEmpty = (arr?: ReadonlyArray<string>) => (arr ?? []).filter((s) => s.trim() !== '')
  const primaryRaw = nonEmpty(item.searchTerms.primary)
  const primaryLower = primaryRaw.map((s) => s.toLowerCase())
  const breadcrumbRaw = nonEmpty(item.searchTerms.breadcrumb)
  const breadcrumbLower = breadcrumbRaw.map((s) => s.toLowerCase())
  const aliasesRaw = nonEmpty(item.searchTerms.aliases)
  const aliasesLower = aliasesRaw.map((s) => s.toLowerCase())
  const exactRaw = nonEmpty(item.searchTerms.exactTokens)
  const exactLower = exactRaw.map((s) => s.toLowerCase())
  const matchedModel = findMatchedProviderModel(item, tokens)
  const titleSpans = () => computeSpansWithPinyin(item.title, searchText, tokens)
  const subSpans = computeSubtitleSpans(item, searchText, tokens)

  if (exactLower.includes(matchLower)) return makeMatch(1000, 0, titleSpans(), matchedModel, subSpans)
  if (primaryLower.includes(matchLower)) return makeMatch(980, 0, titleSpans(), matchedModel, subSpans)

  const displayLower = item.title.toLowerCase()
  if (displayLower.startsWith(matchLower)) {
    return makeMatch(920 + totalBonus, 1, [{ start: 0, end: Math.min(item.title.length, matchLower.length) }], matchedModel, subSpans)
  }
  if (primaryLower.some((p) => p.startsWith(matchLower)) || exactLower.some((e) => e.startsWith(matchLower))) {
    return makeMatch(890 + totalBonus, 1, titleSpans(), matchedModel, subSpans)
  }

  if (tokens.length === 1) {
    const displayAcronym = matchWordInitialAcronym(item.title, matchLower)
    if (displayAcronym !== null) return makeMatch((displayAcronym.exact ? 875 : 845) + totalBonus, 1, displayAcronym.spans, matchedModel, subSpans)
    const displayPinyin = matchChinesePinyin(item.title, matchLower)
    if (displayPinyin !== null && displayPinyin.tier === 1) return makeMatch(displayPinyin.score + totalBonus, 1, displayPinyin.spans, matchedModel, subSpans)
    for (const candidate of [...primaryRaw, ...exactRaw, ...aliasesRaw]) {
      const acronym = matchWordInitialAcronym(candidate, matchLower)
      if (acronym !== null) return makeMatch((acronym.exact ? 855 : 825) + totalBonus, 1, titleSpans(), matchedModel, subSpans)
      const py = matchChinesePinyin(candidate, matchLower)
      if (py !== null && py.tier === 1) return makeMatch(py.score - 15 + totalBonus, 1, titleSpans(), matchedModel, subSpans)
    }
  }

  const allRaw = [...primaryRaw, ...exactRaw, ...breadcrumbRaw, ...aliasesRaw]
  const allLower = [...primaryLower, ...exactLower, ...breadcrumbLower, ...aliasesLower]
  if (tokens.every((tok) => fieldMatchesToken(allRaw, allLower, tok))) {
    let baseScore = 620
    if (tokens.every((tok) => fieldMatchesToken([item.title], [displayLower], tok))) baseScore = displayLower.startsWith(tokens[0]!) ? 780 : 760
    else if (tokens.every((tok) => fieldMatchesToken(primaryRaw, primaryLower, tok))) baseScore = 740
    else if (tokens.every((tok) => fieldMatchesToken(primaryRaw, primaryLower, tok) || fieldMatchesToken(exactRaw, exactLower, tok) || fieldMatchesToken(breadcrumbRaw, breadcrumbLower, tok))) baseScore = 690
    else if (tokens.some((tok) => fieldMatchesToken(primaryRaw, primaryLower, tok) || fieldMatchesToken(exactRaw, exactLower, tok))) baseScore = 650
    return makeMatch(baseScore + totalBonus, 2, titleSpans(), matchedModel, subSpans)
  }

  if (tokens.length === 1) {
    const displayFuzzy = matchFuzzySubsequence(item.title, matchLower)
    if (displayFuzzy !== null) return makeMatch(displayFuzzy.score + totalBonus, 3, displayFuzzy.spans, matchedModel, subSpans)
    const displayPyFuzzy = matchChinesePinyin(item.title, matchLower)
    if (displayPyFuzzy !== null) return makeMatch(displayPyFuzzy.score + totalBonus, 3, displayPyFuzzy.spans, matchedModel, subSpans)
    for (const candidate of [...primaryRaw, ...exactRaw]) {
      const fuzzy = matchFuzzySubsequence(candidate, matchLower)
      if (fuzzy !== null) return makeMatch(Math.max(400, fuzzy.score - 20) + totalBonus, 3, [], matchedModel, subSpans)
      const py = matchChinesePinyin(candidate, matchLower)
      if (py !== null) return makeMatch(Math.max(400, py.score - 20) + totalBonus, 3, [], matchedModel, subSpans)
    }
  }
  return null
}
