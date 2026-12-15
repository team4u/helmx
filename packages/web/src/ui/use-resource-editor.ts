import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { errorText } from '../lib/error-text.js'

export interface ResourceEditorLoad<TItem, TDraft> {
  fetch: (item: TItem) => Promise<TItem>
  merge: (current: TDraft, initial: TDraft, loaded: TDraft) => TDraft
}

export interface ResourceEditorSpec<TItem, TDraft> {
  item: TItem | null
  isNew: boolean
  open: boolean
  scopeKey: string
  toDraft: (item: TItem | null) => TDraft
  load?: ResourceEditorLoad<TItem, TDraft>
  refresh?: (current: TDraft, baseline: TDraft, refreshed: TDraft) => TDraft
  isDirty: (draft: TDraft, baseline: TDraft, isNew: boolean) => boolean
  validate: (draft: TDraft) => string | null
  save: (draft: TDraft, item: TItem | null) => Promise<TItem>
  settle?: (submitted: TDraft, saved: TItem, current: TDraft) => TDraft
  remove?: (item: TItem) => Promise<unknown>
  onSaved?: (saved: TItem) => void
  onDeleted?: (item: TItem) => void
  onClose: () => void
}

export interface ResourceEditor<TDraft> {
  draft: TDraft
  setDraft: Dispatch<SetStateAction<TDraft>>
  patch: (partial: Partial<TDraft>) => void
  isDirty: boolean
  saving: boolean
  deleting: boolean
  busy: boolean
  error: string | null
  canDelete: boolean
  showDeleteConfirm: boolean
  requestDelete: () => void
  cancelDelete: () => void
  confirmDelete: () => Promise<void>
  showDiscardConfirm: boolean
  requestClose: () => void
  discard: () => void
  cancelDiscard: () => void
  save: () => Promise<void>
}

export function useResourceEditor<TItem, TDraft>(spec: ResourceEditorSpec<TItem, TDraft>): ResourceEditor<TDraft> {
  const { item, isNew, open, scopeKey } = spec
  const specRef = useRef(spec)
  specRef.current = spec
  const itemRef = useRef(item)
  itemRef.current = item

  const [draft, setDraft] = useState<TDraft>(() => spec.toDraft(item))
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [baseline, setBaseline] = useState<TDraft>(() => spec.toDraft(item))
  const baselineRef = useRef(baseline)
  baselineRef.current = baseline
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false)

  const mountedRef = useRef(true)
  const scopeGenRef = useRef(0)
  const inFlightRef = useRef<'save' | 'del' | null>(null)
  const isCurrent = (gen: number): boolean => mountedRef.current && scopeGenRef.current === gen

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; scopeGenRef.current += 1 }
  }, [])

  // Re-scope on open / item / create-mode change, dropping late in-flight responses.
  useEffect(() => {
    scopeGenRef.current += 1
    inFlightRef.current = null
    setError(null)
    setSaving(false)
    setDeleting(false)
    setShowDeleteConfirm(false)
    setShowDiscardConfirm(false)
    if (!open) return
    const initial = specRef.current.toDraft(itemRef.current)
    setDraft(initial)
    setBaseline(initial)
    const load = specRef.current.load
    if (load === undefined || specRef.current.isNew || itemRef.current === null) return
    const scopeGen = scopeGenRef.current
    void load.fetch(itemRef.current).then(
      (detail) => {
        if (!isCurrent(scopeGen)) return
        const loaded = specRef.current.toDraft(detail)
        setBaseline(loaded)
        setDraft((current) => load.merge(current, initial, loaded))
      },
      (err: unknown) => { if (isCurrent(scopeGen)) setError(errorText(err)) },
    )
  }, [open, isNew, scopeKey])

  // Same-item authoritative refresh: fold refreshed fields while preserving active edits & in-flight work.
  const seenScopeKeyRef = useRef(scopeKey)
  const seenItemRef = useRef(item)
  useEffect(() => {
    const scopeChanged = seenScopeKeyRef.current !== scopeKey
    seenScopeKeyRef.current = scopeKey
    const previous = seenItemRef.current
    seenItemRef.current = item
    const refresh = specRef.current.refresh
    if (scopeChanged || item === previous || refresh === undefined || !open || isNew || item === null) return
    const refreshed = specRef.current.toDraft(item)
    const prevBase = baselineRef.current
    setBaseline(refreshed)
    setDraft((current) => refresh(current, prevBase, refreshed))
  }, [open, isNew, item, scopeKey])

  const patch = useCallback((partial: Partial<TDraft>) => setDraft((prev) => ({ ...prev, ...partial })), [])

  const save = useCallback(async (): Promise<void> => {
    if (inFlightRef.current !== null) return
    const current = specRef.current
    const submitted = draftRef.current
    const issue = current.validate(submitted)
    if (issue !== null) { setError(issue); return }
    const scopeGen = scopeGenRef.current
    inFlightRef.current = 'save'
    setError(null)
    setSaving(true)
    let saved: TItem
    try {
      saved = await current.save(submitted, itemRef.current)
    } catch (err) {
      if (isCurrent(scopeGen)) setError(errorText(err))
      return
    } finally {
      if (isCurrent(scopeGen)) { inFlightRef.current = null; setSaving(false) }
    }
    if (!isCurrent(scopeGen)) return
    const settle = current.settle ?? ((_sub: TDraft, _saved: TItem, cur: TDraft) => cur)
    setBaseline(settle(submitted, saved, submitted))
    setDraft((editing) => settle(submitted, saved, editing))
    current.onSaved?.(saved)
  }, [])

  const confirmDelete = useCallback(async (): Promise<void> => {
    const current = specRef.current
    const target = itemRef.current
    if (inFlightRef.current !== null || current.remove === undefined || current.isNew || target === null) return
    const scopeGen = scopeGenRef.current
    inFlightRef.current = 'del'
    setError(null)
    setDeleting(true)
    try {
      await current.remove(target)
      if (!isCurrent(scopeGen)) return
      setShowDeleteConfirm(false)
      current.onDeleted?.(target)
    } catch (err) {
      if (!isCurrent(scopeGen)) return
      setShowDeleteConfirm(false)
      setError(errorText(err))
    } finally {
      if (isCurrent(scopeGen)) { inFlightRef.current = null; setDeleting(false) }
    }
  }, [])

  const isDirty = spec.isDirty(draft, baseline, isNew)
  return {
    draft, setDraft, patch, isDirty, saving, deleting, busy: saving || deleting, error,
    canDelete: spec.remove !== undefined && !isNew && item !== null,
    showDeleteConfirm,
    requestDelete: () => setShowDeleteConfirm(true),
    cancelDelete: () => setShowDeleteConfirm(false),
    confirmDelete,
    showDiscardConfirm,
    requestClose: () => (isDirty ? setShowDiscardConfirm(true) : spec.onClose()),
    discard: () => { setShowDiscardConfirm(false); spec.onClose() },
    cancelDiscard: () => setShowDiscardConfirm(false),
    save,
  }
}

export function mergeUneditedFields<TDraft extends object>(current: TDraft, baseline: TDraft, refreshed: TDraft): TDraft {
  const next = { ...current }
  for (const key of Object.keys(refreshed) as Array<keyof TDraft>) {
    if (current[key] === baseline[key]) next[key] = refreshed[key]
  }
  return next
}
