import { createStore } from 'zustand/vanilla'

const sameList = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])

export interface ComposerDirtySnapshot {
  hasDraftText: boolean
  editingEntry: boolean
  hasAttachments: boolean
  hasReferences?: boolean
  busy: boolean
}
export interface ComposerDirtySummary {
  readonly anyDirty: boolean
  readonly conversationIds: ReadonlyArray<number>
  readonly hasUnscopedDirty: boolean
}

export const EMPTY_COMPOSER_DIRTY_SUMMARY: ComposerDirtySummary = {
  anyDirty: false,
  conversationIds: [],
  hasUnscopedDirty: false,
}

const dirtyReports = new Map<string, number | null>()
const composerDirty = createStore<ComposerDirtySummary>(() => EMPTY_COMPOSER_DIRTY_SUMMARY)
export const getComposerDirtySummary = composerDirty.getState
export const subscribeComposerDirty = composerDirty.subscribe

export const isComposerDirtySnapshot = (s: ComposerDirtySnapshot): boolean =>
  s.hasDraftText || s.editingEntry || s.hasAttachments || s.hasReferences === true || s.busy

function updateDirtyReport(key: string, scope: number | null | undefined): void {
  if (dirtyReports.get(key) === scope) return
  if (scope === undefined) dirtyReports.delete(key)
  else dirtyReports.set(key, scope)

  const scopes = new Set(dirtyReports.values())
  const hasUnscopedDirty = scopes.delete(null)
  const conversationIds = [...scopes].filter((id) => id !== null).sort((a, b) => a - b)
  const previous = composerDirty.getState()
  if (hasUnscopedDirty === previous.hasUnscopedDirty && sameList(conversationIds, previous.conversationIds)) return
  composerDirty.setState(dirtyReports.size > 0
    ? { anyDirty: true, conversationIds, hasUnscopedDirty }
    : EMPTY_COMPOSER_DIRTY_SUMMARY, true)
}

export function setComposerDirty(key: string, snapshot: ComposerDirtySnapshot, conversationId?: number): void {
  updateDirtyReport(`composer:${key}`, isComposerDirtySnapshot(snapshot) ? conversationId ?? null : undefined)
}

export function clearComposerDirty(key: string): void {
  updateDirtyReport(`composer:${key}`, undefined)
}

export function setConversationFormDirty(key: string, dirty: boolean, conversationId?: number): void {
  updateDirtyReport(`form:${key}`, dirty ? conversationId ?? null : undefined)
}

export function clearConversationFormDirty(key: string): void {
  updateDirtyReport(`form:${key}`, undefined)
}
