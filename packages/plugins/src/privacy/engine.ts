import { scanCredentialFields, scanKnownCredentials } from './engine-credentials.js'
import { compilePatterns, scanPatterns } from './engine-patterns.js'
import { scanPersonal } from './engine-personal.js'

export type PrivacyKind = 'API_KEY' | 'TOKEN' | 'PASSWORD' | 'PRIVATE_KEY' | 'EMAIL' | 'PHONE' | 'ID_CARD' | 'IP' | 'CUSTOM'
export type PrivacyAction = 'mask' | 'warn' | 'block' | 'ignore'
export type PrivacyConfig = {
  actions: Partial<Record<PrivacyKind, PrivacyAction>>
  words: string[]
  prefixes: string[]
  patterns: string[]
  allow: string[]
  skipProviders: string[]
  maskProviders: string[]
}

type Range = { start: number; end: number }
type Match = Range & { kind: PrivacyKind; action: PrivacyAction }

const DEFAULT_ACTIONS: Record<PrivacyKind, PrivacyAction> = {
  API_KEY: 'mask', TOKEN: 'mask', PASSWORD: 'mask', PRIVATE_KEY: 'mask',
  EMAIL: 'ignore', PHONE: 'ignore', ID_CARD: 'ignore', IP: 'ignore', CUSTOM: 'mask',
}
const ACTIONS: readonly PrivacyAction[] = ['mask', 'warn', 'block', 'ignore']
const PROTECTED = /\{\{HX_(?:API_KEY|TOKEN|PASSWORD|PRIVATE_KEY|EMAIL|PHONE|ID_CARD|IP|CUSTOM)_[\w-]{8,64}\}\}|\[REDACTED\]|\$\{\{[^{}\r\n]*\}\}|\$\{[^{}\r\n]*\}|\$(?:env:)?[a-z_]\w*|%[a-z_]\w*%|\b(?:process|import\.meta)\.env\.[a-z_]\w*|\b(?:process\.env|os\.environ)\[["'][a-z_]\w*["']\]|\b(?:os\.getenv|os\.environ\.get|Deno\.env\.get)\(["'][a-z_]\w*["']\)|\{\{[ \t]*[.\w-]+[ \t]*\}\}/gi
const PREFIX_TOKEN = /[\w~+%-](?:[\w.~+%-]*[\w~+%-])?(?:={1,2}(?![\w.~+%=-]))?/g
const MAX_CANDIDATES = 100_000

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

function strings(value: unknown, field: keyof PrivacyConfig, count: number, length: number): string[] {
  if (!Array.isArray(value) || value.length > count) throw new Error(`Invalid privacy config: ${field} must be an array of at most ${count} entries`)
  for (let index = 0; index < value.length; index++) {
    const entry: unknown = value[index]
    if (typeof entry !== 'string' || entry.length > length || !entry.trim() || entry.includes('\0')) {
      throw new Error(`Invalid privacy config: ${field}[${index}] must be nonblank text of at most ${length} UTF-16 code units`)
    }
  }
  return [...new Set<string>(value)]
}

function byStart(a: Range, b: Range): number {
  return a.start - b.start || b.end - a.end
}

function outsideProtected(ranges: Match[], protectedRanges: Range[]): Match[] {
  let index = 0
  return ranges.filter(range => {
    while (protectedRanges[index] && protectedRanges[index]!.end <= range.start) index++
    return !protectedRanges[index] || protectedRanges[index]!.start >= range.end
  })
}

function outsideAllowed(ranges: Match[], allowed: Range[]): Match[] {
  if (allowed.length === 0) return ranges
  let index = 0
  let coveredEnd = 0
  return ranges.filter(range => {
    while (allowed[index] && allowed[index]!.start <= range.start) {
      coveredEnd = Math.max(coveredEnd, allowed[index++]!.end)
    }
    return range.end > coveredEnd
  })
}

function selectTier(matches: Match[], selected: Match[], keepRemainder: boolean): Match[] {
  const accepted: Match[] = []
  let index = 0
  let tierEnd = 0
  for (const match of matches) {
    let start = Math.max(tierEnd, match.start)
    if (start >= match.end || (!keepRemainder && start !== match.start)) continue
    while (selected[index] && selected[index]!.end <= start) index++
    if (!keepRemainder && selected[index] && selected[index]!.start < match.end) continue
    // A forced word or higher priority credential can cover part of a secret.
    // Preserve the remaining sensitive span without replacing any source twice.
    while (selected[index] && selected[index]!.start < match.end) {
      const covered = selected[index]!
      if (start < covered.start) accepted.push({ ...match, start, end: covered.start })
      start = covered.end
      if (start >= match.end) break
      index++
    }
    if (start < match.end) accepted.push({ ...match, start })
    tierEnd = match.end
  }
  return accepted
}

/**
 * Compile a source-text scanner with half-open UTF-16 offsets. `ignore` disables
 * a category. `allow` compares complete source values and yields to explicit words.
 * Protected placeholders and references take priority over every rule.
 */
export function compilePrivacy(config: PrivacyConfig): (text: string) => Array<{ start: number; end: number; kind: PrivacyKind; action: PrivacyAction }> {
  if (!isRecord(config) || !isRecord(config.actions)) throw new Error('Invalid privacy config: actions must be an object')
  const actions = { ...DEFAULT_ACTIONS }
  for (const [kind, action] of Object.entries(config.actions)) {
    if (!Object.hasOwn(actions, kind) || !ACTIONS.includes(action as PrivacyAction)) {
      throw new Error('Invalid privacy config: unknown kind or action')
    }
    actions[kind as PrivacyKind] = action as PrivacyAction
  }
  const words = strings(config.words, 'words', 256, 4096)
  const prefixes = strings(config.prefixes, 'prefixes', 128, 128)
  for (const [index, prefix] of prefixes.entries()) {
    if (!/^[\w~+%-][\w.~+%-]*$/.test(prefix)) throw new Error(`Invalid privacy config: prefixes[${index}] must use token characters`)
  }
  const patterns = compilePatterns(strings(config.patterns, 'patterns', 16, 512))
  const allow = new Set(strings(config.allow, 'allow', 256, 4096))
  // Provider routing belongs to the caller. Validate both fields at the same boundary.
  strings(config.skipProviders, 'skipProviders', 256, 256)
  strings(config.maskProviders, 'maskProviders', 256, 256)

  return text => {
    if (typeof text !== 'string') throw new TypeError('Privacy scan requires text')
    const wordMatches: Match[] = []
    const prefixMatches: Match[] = []
    const fieldMatches: Match[] = []
    const knownMatches: Match[] = []
    const patternMatches: Match[] = []
    const personalMatches: Match[] = []
    let candidateCount = 0
    const collect = (matches: Match[]) => (start: number, end: number, kind: PrivacyKind) => {
      const action = actions[kind]
      if (action === 'ignore') return
      if (++candidateCount > MAX_CANDIDATES) throw new Error('Privacy scan exceeds the match limit')
      matches.push({ start, end, kind, action })
    }

    if (actions.CUSTOM !== 'ignore') {
      const addWord = collect(wordMatches)
      for (const word of words) {
        for (let start = text.indexOf(word); start !== -1; start = text.indexOf(word, start + 1)) {
          addWord(start, start + word.length, 'CUSTOM')
        }
      }
      if (prefixes.length) {
        const addPrefix = collect(prefixMatches)
        for (const match of text.matchAll(PREFIX_TOKEN)) {
          const token = match[0]
          if (prefixes.some(prefix => token.length > prefix.length && token[prefix.length] !== '=' && token.startsWith(prefix))) {
            addPrefix(match.index, match.index + token.length, 'CUSTOM')
          }
        }
      }
      const addPattern = collect(patternMatches)
      scanPatterns(patterns, text, (start, end) => addPattern(start, end, 'CUSTOM'))
    }
    scanCredentialFields(text, collect(fieldMatches))
    scanKnownCredentials(text, collect(knownMatches))
    scanPersonal(text, kind => actions[kind] !== 'ignore', collect(personalMatches))
    if (candidateCount === 0) return []

    const protectedRanges = Array.from(text.matchAll(PROTECTED), match => ({ start: match.index, end: match.index + match[0].length }))
    const automatic = [prefixMatches, fieldMatches, knownMatches, patternMatches, personalMatches]
    const allowed = allow.size === 0 ? [] : automatic.flatMap(matches => matches.filter(match => (
      match.end - match.start <= 4096 && allow.has(text.slice(match.start, match.end))
    ))).sort(byStart)

    let selected: Match[] = []
    for (const matches of [wordMatches, ...automatic]) {
      if (matches.length === 0) continue
      const keepRemainder = matches !== personalMatches && matches !== patternMatches
      const unprotected = outsideProtected(matches.sort(byStart), protectedRanges)
      const available = matches === wordMatches ? unprotected : outsideAllowed(unprotected, allowed)
      const accepted = selectTier(available, selected, keepRemainder)
      if (accepted.length) selected = selected.concat(accepted).sort(byStart)
    }
    return selected
  }
}
