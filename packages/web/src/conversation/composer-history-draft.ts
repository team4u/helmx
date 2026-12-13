/**
 * Session-scoped unsent draft persistence & input history helpers backed by
 * `@helmx/ui` `UiStateStore` (`tier: 'session'`, scoped per conversation or
 * standby profile so deleted conversations evict automatically, logout clears
 * everything, and sensitive text is never retained long-term on disk).
 *
 * Exports only pure functions, hooks, and TS types (Fast Refresh safe).
 */
import { useCallback, useContext, useMemo } from 'react'
import type { ContextReference, ConversationEntry } from '@helmx/protocol/browser'
import { UiStateStoreContext, usePersistedState } from '@helmx/ui'
import { mergeContextReferences } from './context-references.js'
import { filterRewoundEntries, parseHelmxInputData } from './timeline-helpers.js'

export const COMPOSER_DRAFT_KEY = 'composer-draft' as const
export const COMPOSER_INPUT_HISTORY_KEY = 'composer-input-history' as const

export const MAX_INPUT_HISTORY_ITEMS = 25
export const MAX_HISTORY_TEXT_CHARS = 4000
export const MAX_PERSISTED_DRAFT_CHARS = 16_000

const SENSITIVE_CREDENTIAL_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i,
  /(?<![A-Za-z0-9_])(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*['"]?[^\s'"]{6,}/i,
]

/** True when input appears to contain raw API keys, tokens, private keys, or inline credentials. */
export function containsSensitiveCredentialPattern(text: string): boolean {
  if (text.trim() === '') return false
  return SENSITIVE_CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))
}

export interface PersistedSessionDraft {
  readonly text: string
  readonly references: ContextReference[]
  readonly updatedAt: number
}

export interface InputHistoryItem {
  readonly id: string
  readonly text: string
  readonly references?: ContextReference[]
  readonly createdAt?: number
  readonly source: 'session' | 'timeline'
}

export function conversationDraftScopeKey(conversationId: number): string {
  return `conv:${conversationId}`
}

export function standbyDraftScopeKey(profileId: string): string {
  return `standby:${profileId}`
}

/** Validate an untrusted persisted draft from UiStateStore. */
export function parsePersistedSessionDraft(raw: unknown): PersistedSessionDraft | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const text = typeof obj['text'] === 'string' ? obj['text'].slice(0, MAX_PERSISTED_DRAFT_CHARS) : ''
  const rawRefs = Array.isArray(obj['references']) ? obj['references'] : []
  const references = mergeContextReferences([], rawRefs as ContextReference[]).references
  if (text.trim() === '' && references.length === 0) return null
  if (containsSensitiveCredentialPattern(text)) return null
  const updatedAt =
    typeof obj['updatedAt'] === 'number' && Number.isFinite(obj['updatedAt']) && obj['updatedAt'] > 0
      ? obj['updatedAt']
      : Date.now()
  return { text, references, updatedAt }
}

/** Validate an untrusted persisted input-history array from UiStateStore. */
export function parsePersistedInputHistory(raw: unknown): InputHistoryItem[] {
  if (!Array.isArray(raw)) return []
  const out: InputHistoryItem[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (out.length >= MAX_INPUT_HISTORY_ITEMS) break
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    if (typeof obj['text'] !== 'string') continue
    const text = obj['text'].slice(0, MAX_HISTORY_TEXT_CHARS)
    const trimmed = text.trim()
    if (trimmed === '' || seen.has(trimmed) || containsSensitiveCredentialPattern(text)) continue
    seen.add(trimmed)
    const rawRefs = Array.isArray(obj['references']) ? obj['references'] : []
    const references = mergeContextReferences([], rawRefs as ContextReference[]).references
    const createdAt =
      typeof obj['createdAt'] === 'number' && Number.isFinite(obj['createdAt'])
        ? obj['createdAt']
        : undefined
    out.push({
      id: typeof obj['id'] === 'string' && obj['id'] !== '' ? obj['id'] : `s:${out.length}`,
      text,
      ...(references.length > 0 ? { references } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      source: 'session',
    })
  }
  return out
}

/** Prepend a submitted prompt to the session ring buffer (deduped by trimmed text). */
export function pushSessionInputHistory(
  existing: ReadonlyArray<InputHistoryItem>,
  text: string,
  references?: ReadonlyArray<ContextReference>,
  now: number = Date.now(),
): InputHistoryItem[] {
  const trimmed = text.trim()
  if (trimmed === '' || containsSensitiveCredentialPattern(text)) return [...existing]
  const clamped = text.slice(0, MAX_HISTORY_TEXT_CHARS)
  const validRefs =
    references !== undefined && references.length > 0
      ? mergeContextReferences([], references).references
      : []
  const nextItem: InputHistoryItem = {
    id: `s:${now}`,
    text: clamped,
    ...(validRefs.length > 0 ? { references: validRefs } : {}),
    createdAt: now,
    source: 'session',
  }
  const deduped = existing.filter((item) => item.text.trim() !== trimmed)
  return [nextItem, ...deduped].slice(0, MAX_INPUT_HISTORY_ITEMS)
}

/** Merge session-submitted prompts with conversation timeline human inputs (newest first, deduped). */
export function buildMergedInputHistory(
  sessionHistory: ReadonlyArray<InputHistoryItem>,
  entries?: ReadonlyArray<ConversationEntry>,
  query = '',
): InputHistoryItem[] {
  const seen = new Set<string>()
  const merged: InputHistoryItem[] = []

  for (const item of sessionHistory) {
    const key = item.text.trim()
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }

  if (entries !== undefined && entries.length > 0) {
    const activeEntries = filterRewoundEntries(entries)
    for (let i = activeEntries.length - 1; i >= 0; i -= 1) {
      const entry = activeEntries[i]!
      if (entry.kind !== 'helmx.input') continue
      const parsed = parseHelmxInputData(entry.data)
      if (parsed === undefined || parsed.origin !== 'human') continue
      if (containsSensitiveCredentialPattern(parsed.text)) continue
      const key = parsed.text.trim()
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      const validRefs =
        parsed.references !== undefined && parsed.references.length > 0
          ? mergeContextReferences([], parsed.references).references
          : []
      const ts = parsed.createdAt ?? (typeof entry.createdAt === 'number' ? entry.createdAt : undefined)
      merged.push({
        id: `t:${entry.id}`,
        text: parsed.text.slice(0, MAX_HISTORY_TEXT_CHARS),
        ...(validRefs.length > 0 ? { references: validRefs } : {}),
        ...(ts !== undefined ? { createdAt: ts } : {}),
        source: 'timeline',
      })
      if (merged.length >= MAX_INPUT_HISTORY_ITEMS) break
    }
  }

  const tokens = query.trim().toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (tokens.length === 0) return merged
  return merged.filter((item) => {
    const haystack = item.text.toLowerCase()
    return tokens.every((tok) => haystack.includes(tok))
  })
}

export interface ComposerDraftPersistence {
  readonly readSavedDraft: (scopeKey: string) => PersistedSessionDraft | null
  readonly writeSavedDraft: (scopeKey: string, draft: { text: string; references: ReadonlyArray<ContextReference> }) => void
  readonly clearSavedDraft: (scopeKey: string) => void
  readonly recordInputHistory: (scopeKey: string, text: string, references?: ReadonlyArray<ContextReference>) => void
}

/** Imperative `UiStateStore` bridge (`tier: 'session'`) for Composer / Standby draft recovery and history. */
export function useComposerDraftPersistence(): ComposerDraftPersistence {
  const store = useContext(UiStateStoreContext)

  const readSavedDraft = useCallback(
    (scopeKey: string): PersistedSessionDraft | null => {
      if (store === null || scopeKey === '') return null
      return store.get<PersistedSessionDraft | null>(
        { owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey },
        null,
        { tier: 'session', parse: (v: unknown) => parsePersistedSessionDraft(v) ?? undefined },
      )
    },
    [store],
  )

  const writeSavedDraft = useCallback(
    (scopeKey: string, draft: { text: string; references: ReadonlyArray<ContextReference> }): void => {
      if (store === null || scopeKey === '') return
      const validRefs = mergeContextReferences([], draft.references).references
      if (
        (draft.text.trim() === '' && validRefs.length === 0) ||
        containsSensitiveCredentialPattern(draft.text)
      ) {
        store.clear({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey }, { tier: 'session' })
        return
      }
      store.set<PersistedSessionDraft>(
        { owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey },
        {
          text: draft.text.slice(0, MAX_PERSISTED_DRAFT_CHARS),
          references: validRefs,
          updatedAt: Date.now(),
        },
        { tier: 'session', debounceMs: 250 },
      )
    },
    [store],
  )

  const clearSavedDraft = useCallback(
    (scopeKey: string): void => {
      if (store === null || scopeKey === '') return
      store.clear({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey }, { tier: 'session' })
    },
    [store],
  )

  const recordInputHistory = useCallback(
    (scopeKey: string, text: string, references?: ReadonlyArray<ContextReference>): void => {
      if (store === null || scopeKey === '') return
      if (text.trim() === '' || containsSensitiveCredentialPattern(text)) return
      const existing = store.get<InputHistoryItem[]>(
        { owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey },
        EMPTY_HISTORY,
        { tier: 'session', parse: (v: unknown) => parsePersistedInputHistory(v) },
      )
      const next = pushSessionInputHistory(existing, text, references)
      store.set<InputHistoryItem[]>(
        { owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey },
        next,
        { tier: 'session' },
      )
    },
    [store],
  )

  return useMemo(
    () => ({ readSavedDraft, writeSavedDraft, clearSavedDraft, recordInputHistory }),
    [readSavedDraft, writeSavedDraft, clearSavedDraft, recordInputHistory],
  )
}

const EMPTY_HISTORY: InputHistoryItem[] = []

/** Session-scoped submitted input history (`tier: 'session'`). */
export function useComposerInputHistory(scopeKey: string): {
  readonly sessionHistory: InputHistoryItem[]
  readonly recordSubmitted: (text: string, references?: ReadonlyArray<ContextReference>) => void
} {
  const parse = useCallback((raw: unknown) => parsePersistedInputHistory(raw), [])
  const [sessionHistory, setSessionHistory] = usePersistedState<InputHistoryItem[]>(
    COMPOSER_INPUT_HISTORY_KEY,
    EMPTY_HISTORY,
    { tier: 'session', scopeKey, parse },
  )
  const recordSubmitted = useCallback(
    (text: string, references?: ReadonlyArray<ContextReference>): void => {
      if (text.trim() === '' || containsSensitiveCredentialPattern(text)) return
      setSessionHistory((prev) => pushSessionInputHistory(prev, text, references))
    },
    [setSessionHistory],
  )
  return useMemo(() => ({ sessionHistory, recordSubmitted }), [sessionHistory, recordSubmitted])
}
