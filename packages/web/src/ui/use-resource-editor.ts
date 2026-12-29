import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { useAsyncOps, usePendingActions } from '../centers/center-hooks.js'
import { errorText } from '../lib/error-text.js'

export interface ResourceEditorLoad<TItem, TDraft> {
  fetch: (item: TItem) => Promise<TItem>
  merge: (current: TDraft, baseline: TDraft, loaded: TDraft) => TDraft
}

export interface ResourceEditorSpec<TItem, TDraft> {
  item: TItem | null
  isNew: boolean
  open: boolean
  scopeKey: string
  toDraft: (item: TItem | null, baseline?: TDraft) => TDraft
  load?: ResourceEditorLoad<TItem, TDraft>
  refresh?: (current: TDraft, baseline: TDraft, refreshed: TDraft) => TDraft
  isDirty: (draft: TDraft, baseline: TDraft, isNew: boolean) => boolean
  validate: (draft: TDraft) => string | null
  save: (draft: TDraft, item: TItem | null) => Promise<TItem>
  settle?: (submitted: TDraft, saved: TItem, current: TDraft) => TDraft
  remove?: (item: TItem) => Promise<unknown>
  onSaved?: (saved: TItem) => void
  onDeleted?: (item: TItem) => void
  sections?: { dirty: boolean; busy: boolean }
  onClose: () => void
}

export type ResourceEditor<TDraft> = ReturnType<typeof useResourceEditor<unknown, TDraft>>

export function useResourceEditor<TItem, TDraft>(spec: ResourceEditorSpec<TItem, TDraft>) {
  const { item, isNew, open, scopeKey } = spec
  const scope = JSON.stringify([open, isNew, scopeKey])
  const { pending, run, isBusy } = usePendingActions<'save' | 'delete'>(scope)
  const reads = useAsyncOps(scope)
  const currentSpec = useStableCallback(() => spec)
  const initialForm = () => {
    const draft = spec.toDraft(item)
    return { scope, item, draft, baseline: draft }
  }
  const [form, setForm] = useState(initialForm)
  const { draft, baseline } = form
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<'delete' | 'discard' | null>(null)

  // Re-scope before committing the new dialog so the previous draft is never displayed for another item.
  if (scope !== form.scope) {
    setForm(initialForm())
    setError(null)
    setConfirm(null)
  } else if (spec.refresh && open && !isNew && item !== null && item !== form.item) {
    // Same-item authoritative refresh: fold refreshed fields while preserving active edits & in-flight work.
    const refreshed = spec.toDraft(item, baseline)
    setForm({ scope, item, draft: spec.refresh(draft, baseline, refreshed), baseline: refreshed })
  }

  useEffect(() => {
    const { load, item: target } = currentSpec()
    if (!open || !load || isNew || target === null) return
    const current = reads.begin('default')
    void load.fetch(target).then(
      (detail) => {
        if (!current()) return
        const { toDraft } = currentSpec()
        const loaded = toDraft(detail)
        setForm((prev) => {
          if (prev.scope !== scope) return prev
          // A newer catalog entry wins over a late GET, which can still supply detail-only fields.
          const next = prev.item === target ? loaded : toDraft(prev.item, loaded)
          return { ...prev, draft: load.merge(prev.draft, prev.baseline, next), baseline: next }
        })
      },
      (err: unknown) => { if (current()) setError(errorText(err)) },
    )
  }, [scope, currentSpec, reads])

  const setDraft: Dispatch<SetStateAction<TDraft>> = useCallback((update) => {
    setForm((form) => ({ ...form, draft: typeof update === 'function' ? (update as (draft: TDraft) => TDraft)(form.draft) : update }))
  }, [])
  const patch = useCallback((partial: Partial<TDraft>) => setDraft((prev) => ({ ...prev, ...partial })), [setDraft])

  const isDirty = spec.isDirty(draft, baseline, isNew)
  const mutate = useStableCallback(async (kind: 'save' | 'delete') => {
    if (isBusy() || spec.sections?.busy) return
    const { settle } = spec
    if (kind === 'save') {
      if (!isNew && !isDirty) return
      const issue = spec.validate(draft)
      if (issue !== null) { setError(issue); return }
    }
    await run('form', kind, async (current) => {
      try {
        if (kind === 'delete') {
          if (isNew || item === null || !spec.remove) return
          setError(null)
          await spec.remove(item)
          if (current()) spec.onDeleted?.(item)
          return
        }
        setError(null)
        const saved = await spec.save(draft, item)
        if (!current()) return
        reads.invalidate()
        setForm((prev) => ({
          ...prev,
          baseline: settle ? settle(draft, saved, draft) : draft,
          draft: settle ? settle(draft, saved, prev.draft) : prev.draft,
        }))
        spec.onSaved?.(saved)
      } catch (err) {
        if (current()) setError(errorText(err))
      } finally {
        if (current() && kind === 'delete') setConfirm(null)
      }
    })
  })

  return {
    draft, baseline, setDraft, patch, isDirty, saving: pending.get('form') === 'save', deleting: pending.get('form') === 'delete', busy: pending.size > 0 || spec.sections?.busy === true, error,
    canDelete: spec.remove !== undefined && !isNew && item !== null,
    showDeleteConfirm: confirm === 'delete',
    requestDelete: () => setConfirm('delete'),
    cancelDelete: () => setConfirm(null),
    confirmDelete: () => mutate('delete'),
    showDiscardConfirm: confirm === 'discard',
    requestClose: () => {
      if (isBusy() || spec.sections?.busy) return
      if (isDirty || spec.sections?.dirty) setConfirm('discard')
      else spec.onClose()
    },
    discard: () => { setConfirm(null); spec.onClose() },
    cancelDiscard: () => setConfirm(null),
    save: () => mutate('save'),
  }
}

export function mergeUneditedFields<TDraft extends object>(current: TDraft, baseline: TDraft, refreshed: TDraft): TDraft {
  const next = { ...current }
  for (const key of Object.keys(refreshed) as Array<keyof TDraft>) {
    if (current[key] === baseline[key]) next[key] = refreshed[key]
  }
  return next
}
