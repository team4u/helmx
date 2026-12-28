import { useMemo } from 'react'
import {
  isDirectHumanInput, isPlainObject, isRecord, MODEL_THINKING_LEVELS, MODEL_REF_PATTERN, type ContextReference, type ConversationEntry,
  type DraftScope,
} from '@helmx/protocol/browser'
import { usePersistedState, useUiStateStore, type UiStateStore } from '@helmx/ui'
import { allowsLocalComposerInput } from '../lib/content-protection.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { isDraftScope } from '../lib/target-path-model.js'
import { normalizeDroppedArtifact } from './composer-drag-drop.js'
import { normalizeNextTurnOverride, type NextTurnModelOverride, type PendingAttachment } from './composer-model.js'
import { contextReferenceKey, mergeContextReferences } from './context-references.js'
import { containsSensitiveCredentialPattern } from './credential-patterns.js'
import { filterRewoundEntries } from './timeline-entries.js'
import { parseHelmxInputData } from './timeline-input.js'

export interface ComposerDraftScope {
  groups?: DraftScope[]
  independent?: true
  commandOwner?: { slash: string; pluginId: string; id: string }
}

export const COMPOSER_DRAFT_KEY = 'composer-draft' as const
export const COMPOSER_INPUT_HISTORY_KEY = 'composer-input-history' as const
const MAX_INPUT_HISTORY_ITEMS = 25
export const MAX_HISTORY_TEXT_CHARS = 4000
const MAX_PERSISTED_DRAFT_CHARS = 16_000

export interface PersistedSessionDraft extends ComposerDraftScope {
  readonly text: string
  readonly references: ContextReference[]
  readonly attachments?: PendingAttachment[]
  readonly updatedAt: number
  readonly modelOverride?: NextTurnModelOverride
}
export interface InputHistoryItem {
  readonly id: string
  readonly text: string
  readonly references?: ContextReference[]
  readonly createdAt?: number
  readonly source: 'session' | 'timeline'
}

export const conversationDraftScopeKey = (conversationId: number): string => `conv:${conversationId}`
export const standbyDraftScopeKey = (draftKey: string): string => `standby:${draftKey}`

function parsePersistedSessionDraft(raw: unknown): PersistedSessionDraft | null {
  if (!isRecord(raw)) return null
  const rawText = typeof raw.text === 'string' ? raw.text : ''
  if (containsSensitiveCredentialPattern(rawText)) return null
  const text = rawText.slice(0, MAX_PERSISTED_DRAFT_CHARS)
  const references = mergeContextReferences([], Array.isArray(raw.references) ? raw.references : []).references
  if (hasSensitiveQuote(references)) return null
  const fields = raw.modelOverride
  let modelOverride: NextTurnModelOverride | undefined
  if (isRecord(fields)) {
    const model = fields['model']
    const thinkingLevel = MODEL_THINKING_LEVELS.find((level) => level === fields['thinkingLevel'])
    modelOverride = normalizeNextTurnOverride({
      model: typeof model === 'string' && MODEL_REF_PATTERN.test(model) ? model : undefined,
      thinkingLevel,
      modelScope: fields['modelScope'] === 'session' ? 'session' : undefined,
    })
  }
  const attachments = Array.isArray(raw.attachments) ? raw.attachments.flatMap(item => {
    const attachment = normalizeDroppedArtifact(item)
    return attachment ? [attachment] : []
  }) : []
  if (text.trim() === '' && references.length === 0 && attachments.length === 0 && modelOverride === undefined) return null
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : Date.now()
  return { text, references, updatedAt, ...(attachments.length > 0 && { attachments }), ...(modelOverride === undefined ? {} : { modelOverride }) }
}

// Compare the same bounded text the user can recall after reload.
function historyText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return
  const text = raw.slice(0, MAX_HISTORY_TEXT_CHARS)
  return text.trim() ? text : undefined
}

function hasSensitiveQuote(references: ReadonlyArray<ContextReference> | undefined): boolean {
  return references?.some(ref => ref.quote && containsSensitiveCredentialPattern(ref.quote.text)) ?? false
}

function historyItem(source: InputHistoryItem['source'], id: string, text: string, rawRefs: unknown, createdAt: unknown): InputHistoryItem {
  const references = Array.isArray(rawRefs) ? mergeContextReferences([], rawRefs).references : []
  return {
    id, text, source,
    ...(references.length && { references }),
    ...(typeof createdAt === 'number' && Number.isFinite(createdAt) && { createdAt }),
  }
}

function historyKey(item: InputHistoryItem): string {
  return JSON.stringify([item.text.trim(), item.references?.map(contextReferenceKey) ?? []])
}

export function parsePersistedInputHistory(raw: unknown): InputHistoryItem[] {
  if (!Array.isArray(raw)) return []
  const out: InputHistoryItem[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (out.length >= MAX_INPUT_HISTORY_ITEMS) break
    if (!isRecord(entry)) continue
    if (typeof entry.text !== 'string' || containsSensitiveCredentialPattern(entry.text)) continue
    const text = historyText(entry.text)
    if (!text) continue
    const id = typeof entry.id === 'string' && entry.id ? entry.id : `s:${out.length}`
    const item = historyItem('session', id, text, entry.references, entry.createdAt)
    if (hasSensitiveQuote(item.references)) continue
    const key = historyKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

export function pushSessionInputHistory(
  existing: InputHistoryItem[],
  rawText: string,
  references?: ReadonlyArray<ContextReference>,
  now: number = Date.now(),
): InputHistoryItem[] {
  if (containsSensitiveCredentialPattern(rawText)) return existing
  const text = historyText(rawText)
  if (!text) return existing
  const next = historyItem('session', `s:${now}`, text, references, now)
  if (hasSensitiveQuote(next.references)) return existing
  const key = historyKey(next)
  return [next, ...existing.filter(item => historyKey(item) !== key)].slice(0, MAX_INPUT_HISTORY_ITEMS)
}

export function buildMergedInputHistory(
  sessionHistory: ReadonlyArray<InputHistoryItem>,
  entries?: ReadonlyArray<ConversationEntry>,
  query = '',
): InputHistoryItem[] {
  const seen = new Set<string>()
  const merged: InputHistoryItem[] = []
  function append(item: InputHistoryItem) {
    const key = historyKey(item)
    if (seen.has(key)) return
    seen.add(key)
    merged.push(item)
  }
  for (const item of sessionHistory) {
    if (merged.length >= MAX_INPUT_HISTORY_ITEMS) break
    append(item)
  }
  if (entries?.length && merged.length < MAX_INPUT_HISTORY_ITEMS) {
    const active = filterRewoundEntries(entries)
    for (let i = active.length - 1; i >= 0 && merged.length < MAX_INPUT_HISTORY_ITEMS; i--) {
      const entry = active[i]!
      if (entry.kind !== 'helmx.input' || !isDirectHumanInput(entry.data)) continue
      const parsed = parseHelmxInputData(entry.data)
      if (!parsed) continue
      const text = historyText(parsed.text)
      if (text) append(historyItem('timeline', `t:${entry.id}`, text, parsed.references, parsed.createdAt ?? entry.createdAt))
    }
  }
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return merged
  return merged.filter((item) => {
    const lower = item.text.toLowerCase()
    return tokens.every((tok) => lower.includes(tok))
  })
}

const EMPTY_HISTORY: InputHistoryItem[] = []
const SESSION_DRAFT_OPTIONS = { tier: 'session', parse: (value: unknown) => parsePersistedSessionDraft(value) ?? undefined } as const
// Group membership must be validated and restored atomically with the conversation draft.
const CONVERSATION_DRAFT_OPTIONS = {
  tier: 'session',
  parse(raw: unknown): PersistedSessionDraft | undefined {
    if (!isPlainObject(raw)) return
    const draft = parsePersistedSessionDraft(raw)
    if (!draft || (raw.independent !== undefined && raw.independent !== true)) return
    if (raw.independent) draft.independent = true
    const owner = raw.commandOwner
    if (owner !== undefined) {
      if (!isPlainObject(owner) || typeof owner.slash !== 'string' || typeof owner.pluginId !== 'string' || typeof owner.id !== 'string') return
      draft.commandOwner = { slash: owner.slash, pluginId: owner.pluginId, id: owner.id }
    }
    if (Array.isArray(raw.groups) && raw.groups.every(isDraftScope)) {
      draft.groups = raw.groups.map(({ pluginId, id }) => ({ pluginId, id }))
    }
    return draft
  },
} as const
const draftOptions = (key: string) => key.startsWith('conv:') ? CONVERSATION_DRAFT_OPTIONS : SESSION_DRAFT_OPTIONS
const SESSION_HISTORY_OPTIONS = { tier: 'session', parse: parsePersistedInputHistory } as const
const draftAddress = (scopeKey: string) => ({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey })

export const readSavedComposerDraft = (store: UiStateStore | null, scopeKey: string): PersistedSessionDraft | null =>
  scopeKey ? store?.get(draftAddress(scopeKey), null, draftOptions(scopeKey)) ?? null : null

// A storage-blocked move hands the saved content back to the in-memory editor.
export function moveSavedStandbyDraft(store: UiStateStore, from: string, to: string, canPersist: boolean): PersistedSessionDraft | null | false {
  const source = standbyDraftScopeKey(from)
  const destination = standbyDraftScopeKey(to)
  if (readSavedComposerDraft(store, destination)) return false
  const saved = readSavedComposerDraft(store, source)
  if (!saved) return null
  if (canPersist) store.set(draftAddress(destination), saved, SESSION_DRAFT_OPTIONS)
  store.clear(draftAddress(source), SESSION_DRAFT_OPTIONS)
  return canPersist ? null : saved
}

export function useComposerDraftPersistence() {
  const store = useUiStateStore()
  const host = useHelmxExternalStore()
  return useMemo(() => {
    const clearSavedDraft = (scopeKey: string): void => {
      if (scopeKey) store?.clear(draftAddress(scopeKey), draftOptions(scopeKey))
    }
    return {
      clearSavedDraft,
      readSavedDraft: (scopeKey: string) => readSavedComposerDraft(store, scopeKey),
      writeSavedDraft(scopeKey: string, draft: ComposerDraftScope & { text: string; references: ReadonlyArray<ContextReference>; attachments?: ReadonlyArray<PendingAttachment>; modelOverride?: NextTurnModelOverride }): PersistedSessionDraft | undefined {
        if (!store || !scopeKey || host?.getComposerPersistenceEpoch() === undefined) return
        const saved = draftOptions(scopeKey).parse({ ...draft, updatedAt: Date.now() })
        if (saved === undefined) clearSavedDraft(scopeKey)
        // A delayed browser write could run after content protection has been enabled.
        else store.set(draftAddress(scopeKey), saved, { tier: 'session' })
        return saved
      },
      captureInputHistory() {
        // Acknowledgement can arrive after protection was enabled and then disabled again.
        const epoch = host?.getComposerPersistenceEpoch()
        return (scopeKey: string, text: string, references?: ReadonlyArray<ContextReference>): void => {
          if (!store || !scopeKey || epoch === undefined || host?.getComposerPersistenceEpoch() !== epoch) return
          const address = { owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey }
          const existing = store.get(address, EMPTY_HISTORY, SESSION_HISTORY_OPTIONS)
          const next = pushSessionInputHistory(existing, text, references)
          if (next !== existing) store.set(address, next, SESSION_HISTORY_OPTIONS)
        }
      },
    }
  }, [host, store])
}

export function useComposerInputHistory(scopeKey: string): InputHistoryItem[] {
  const [history] = usePersistedState(COMPOSER_INPUT_HISTORY_KEY, EMPTY_HISTORY, { ...SESSION_HISTORY_OPTIONS, scopeKey, owner: 'host' })
  const allowed = useHelmxSelector(allowsLocalComposerInput, () => false)
  return allowed ? history : EMPTY_HISTORY
}
