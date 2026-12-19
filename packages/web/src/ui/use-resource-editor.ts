import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { useAsyncOps } from '../centers/center-hooks.js'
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
  const ops = useAsyncOps<'load' | 'mutation'>()
  const [{ draft, baseline }, setForm] = useState(() => {
    const initial = spec.toDraft(item)
    return { draft: initial, baseline: initial }
  })
  const draftRef = useRef(draft)
  draftRef.current = draft
  const inFlightRef = useRef(false)
  const [pending, setPending] = useState<'save' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false)

  // Re-scope on open / item / create-mode change, dropping late in-flight responses.
  useEffect(() => {
    ops.invalidate()
    inFlightRef.current = false
    setError(null)
    setPending(null)
    setShowDeleteConfirm(false)
    setShowDiscardConfirm(false)
    if (!open) return
    const { toDraft, item: target, load } = specRef.current
    const initial = toDraft(target)
    setForm({ draft: initial, baseline: initial })
    if (load === undefined || isNew || target === null) return
    const current = ops.begin('load')
    void load.fetch(target).then(
      (detail) => {
        if (!current()) return
        const loaded = specRef.current.toDraft(detail)
        setForm(({ draft }) => ({ draft: load.merge(draft, initial, loaded), baseline: loaded }))
      },
      (err: unknown) => { if (current()) setError(errorText(err)) },
    )
  }, [open, isNew, scopeKey, ops])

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
    setForm(({ draft, baseline }) => ({ draft: refresh(draft, baseline, refreshed), baseline: refreshed }))
  }, [open, isNew, item, scopeKey])

  const setDraft: Dispatch<SetStateAction<TDraft>> = useCallback((update) => {
    setForm((form) => ({ ...form, draft: typeof update === 'function' ? (update as (draft: TDraft) => TDraft)(form.draft) : update }))
  }, [])
  const patch = useCallback((partial: Partial<TDraft>) => setDraft((prev) => ({ ...prev, ...partial })), [setDraft])

  const startMutation = useCallback((kind: 'save' | 'delete') => {
    const current = ops.begin('mutation')
    inFlightRef.current = true
    setError(null)
    setPending(kind)
    return {
      current,
      finish() {
        if (!current()) return
        inFlightRef.current = false
        setPending(null)
      },
    }
  }, [ops])

  const save = useCallback(async (): Promise<void> => {
    if (inFlightRef.current) return
    const spec = specRef.current
    const submitted = draftRef.current
    const issue = spec.validate(submitted)
    if (issue !== null) { setError(issue); return }
    const op = startMutation('save')
    let saved: TItem
    try {
      saved = await spec.save(submitted, spec.item)
    } catch (err) {
      if (op.current()) setError(errorText(err))
      return
    } finally {
      op.finish()
    }
    if (!op.current()) return
    const settle = spec.settle
    setForm(({ draft }) => ({
      baseline: settle ? settle(submitted, saved, submitted) : submitted,
      draft: settle ? settle(submitted, saved, draft) : draft,
    }))
    spec.onSaved?.(saved)
  }, [startMutation])

  const confirmDelete = useCallback(async (): Promise<void> => {
    const { item, isNew, remove, onDeleted } = specRef.current
    if (inFlightRef.current || remove === undefined || isNew || item === null) return
    const op = startMutation('delete')
    try {
      await remove(item)
      if (!op.current()) return
      setShowDeleteConfirm(false)
      onDeleted?.(item)
    } catch (err) {
      if (!op.current()) return
      setShowDeleteConfirm(false)
      setError(errorText(err))
    } finally {
      op.finish()
    }
  }, [startMutation])

  const isDirty = spec.isDirty(draft, baseline, isNew)
  return {
    draft, setDraft, patch, isDirty, saving: pending === 'save', deleting: pending === 'delete', busy: pending !== null, error,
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
