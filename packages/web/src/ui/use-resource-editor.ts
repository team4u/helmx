/**
 * Resource editor lifecycle: the one owner of the
 * "list item -> draft -> dirty -> validate -> save / delete -> error -> confirm -> close"
 * state machine behind System Center edit drawers (Profiles, Templates, ...).
 *
 * A page declares only its pure draft mapping and API calls; the hook owns the
 * mechanics that every drawer used to hand-roll:
 * - scope: opening, switching the item or toggling create mode rebuilds the draft
 *   and drops every in-flight result (late fetch / save / delete responses must
 *   never write into another item's form); SSE refreshes of the same item keep edits;
 * - optional async detail hydration that only fills fields the user has not touched;
 * - busy / error / confirm state, the dirty close guard and save-then-delete mutex.
 *
 * Pure `.ts` hook module (Fast Refresh friendly).
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { errorText } from '../lib/error-text.js'

export interface ResourceEditorLoad<TItem, TDraft> {
  fetch: (item: TItem) => Promise<TItem>
  /** Folds the loaded draft into the in-progress one; `initial` is the pre-load draft to compare against. */
  merge: (current: TDraft, initial: TDraft, loaded: TDraft) => TDraft
}

export interface ResourceEditorSpec<TItem, TDraft> {
  /** Edited list item; `null` while creating (or when the drawer has no selection). */
  item: TItem | null
  isNew: boolean
  open: boolean
  /** Identity of the edited item (`''` while creating); a change re-scopes the editor. */
  scopeKey: string
  /** Draft from a list summary or a loaded full detail (`null` = the empty create draft). */
  toDraft: (item: TItem | null) => TDraft
  /** Optional async full-detail hydration for list summaries that are partial. */
  load?: ResourceEditorLoad<TItem, TDraft>
  /**
   * Same-item authoritative refresh: when the parent hands over a new `item` object for the
   * open editor's current `scopeKey` (SSE / asset refresh), a clean draft is rebuilt from it,
   * edited fields are kept and unedited fields take the refreshed values. Only for items whose
   * list objects are complete (never for partial summaries hydrated through `load`).
   * In-flight saves are untouched: no generation bump, no busy reset.
   */
  refresh?: (current: TDraft, baseline: TDraft, refreshed: TDraft) => TDraft
  isDirty: (draft: TDraft, baseline: TDraft, isNew: boolean) => boolean
  /** First issue to surface instead of submitting, or `null` to save. */
  validate: (draft: TDraft) => string | null
  save: (draft: TDraft, item: TItem | null) => Promise<TItem>
  /**
   * Draft to keep editing from after a successful save; the new clean baseline is
   * `settle(submitted, saved, submitted)`. `current` carries every change made since
   * `submitted` (edits typed while saving, a same-ID refresh landing during the request):
   * a settle must fold it in, never rebuild from `saved` alone, or those updates are lost.
   * Defaults to returning its third argument untouched.
   */
  settle?: (submitted: TDraft, saved: TItem, current: TDraft) => TDraft
  /** Presence makes the drawer deletable (existing items only). */
  remove?: (item: TItem) => Promise<unknown>
  onSaved?: (saved: TItem) => void
  onDeleted?: (item: TItem) => void
  onClose: () => void
}

export interface ResourceEditor<TDraft> {
  draft: TDraft
  setDraft: Dispatch<SetStateAction<TDraft>>
  /** Shallow merge into the draft. */
  patch: (partial: Partial<TDraft>) => void
  isDirty: boolean
  saving: boolean
  deleting: boolean
  /** `true` while saving or deleting: lock the form controls. */
  busy: boolean
  error: string | null
  canDelete: boolean
  showDeleteConfirm: boolean
  requestDelete: () => void
  cancelDelete: () => void
  /** Runs `remove`; no-op while another save / delete is in flight. */
  confirmDelete: () => Promise<void>
  showDiscardConfirm: boolean
  /** Close request: a dirty form opens the discard confirmation instead of closing. */
  requestClose: () => void
  /** Confirms the discard dialog: drop edits and close. */
  discard: () => void
  /** Cancels the discard dialog: keep editing. */
  cancelDiscard: () => void
  /** Validates then submits; no-op while another save / delete is in flight. */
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
  const isCurrent = (scopeGen: number): boolean => mountedRef.current && scopeGenRef.current === scopeGen

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scopeGenRef.current += 1
    }
  }, [])

  // Re-scope on open / item / create-mode change: rebuild the draft and drop transient
  // state so late results from the previous scope are discarded. Same-item refreshes
  // (new object, same `scopeKey`) are handled separately below.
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
      (err: unknown) => {
        if (isCurrent(scopeGen)) setError(errorText(err))
      },
    )
  }, [open, isNew, scopeKey])

  // Same-item refresh (new object, same `scopeKey`, drawer open): fold the refreshed item into the
  // draft without touching in-flight work. A scope change in the same commit was already handled by
  // the re-scope effect above, so it is skipped here.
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
    const previousBaseline = baselineRef.current
    setBaseline(refreshed)
    setDraft((current) => refresh(current, previousBaseline, refreshed))
  }, [open, isNew, item, scopeKey])

  const patch = useCallback((partial: Partial<TDraft>) => {
    setDraft((prev) => ({ ...prev, ...partial }))
  }, [])

  const save = useCallback(async (): Promise<void> => {
    if (inFlightRef.current !== null) return
    const current = specRef.current
    const submitted = draftRef.current
    const issue = current.validate(submitted)
    if (issue !== null) {
      setError(issue)
      return
    }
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
      if (isCurrent(scopeGen)) {
        inFlightRef.current = null
        setSaving(false)
      }
    }
    if (!isCurrent(scopeGen)) return
    // Default: keep whatever the user is editing; the baseline simply follows the submitted draft.
    const settle = current.settle ?? ((_submitted: TDraft, _saved: TItem, current: TDraft) => current)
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
      if (isCurrent(scopeGen)) {
        inFlightRef.current = null
        setDeleting(false)
      }
    }
  }, [])

  const isDirty = spec.isDirty(draft, baseline, isNew)
  const canDelete = spec.remove !== undefined && !isNew && item !== null

  const requestClose = (): void => {
    if (isDirty) setShowDiscardConfirm(true)
    else spec.onClose()
  }

  return {
    draft,
    setDraft,
    patch,
    isDirty,
    saving,
    deleting,
    busy: saving || deleting,
    error,
    canDelete,
    showDeleteConfirm,
    requestDelete: () => setShowDeleteConfirm(true),
    cancelDelete: () => setShowDeleteConfirm(false),
    confirmDelete,
    showDiscardConfirm,
    requestClose,
    discard: () => {
      setShowDiscardConfirm(false)
      spec.onClose()
    },
    cancelDiscard: () => setShowDiscardConfirm(false),
    save,
  }
}

/**
 * Default same-item refresh merge for flat drafts: every field still equal to the last
 * baseline takes the refreshed value; fields the user changed keep the user's input.
 */
export function mergeUneditedFields<TDraft extends object>(current: TDraft, baseline: TDraft, refreshed: TDraft): TDraft {
  const next = { ...current }
  for (const key of Object.keys(refreshed) as Array<keyof TDraft>) {
    if (current[key] === baseline[key]) next[key] = refreshed[key]
  }
  return next
}
