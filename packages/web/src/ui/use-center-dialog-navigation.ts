import { useCallback, useMemo } from 'react'
import { useLocationTargets, useStoreActions } from '../lib/store-context.js'
import type { CENTER_TARGETS, ResolvedTarget } from '../lib/types.js'

export type CenterTargetKind = (typeof CENTER_TARGETS)[number]
export type CenterTarget<K extends CenterTargetKind> = Extract<ResolvedTarget, { kind: K }>

export function useCenterTarget<K extends CenterTargetKind>(kind: K, isSplit: boolean): CenterTarget<K> | null {
  const { primaryTarget, rightTarget } = useLocationTargets()
  const active = isSplit ? rightTarget : primaryTarget
  return active !== null && active.kind === kind ? (active as CenterTarget<K>) : null
}

export interface UseCenterDialogNavigationOptions<K extends CenterTargetKind, T extends { id: string }> {
  kind: K
  isSplit: boolean
  items: ReadonlyArray<T>
  readSelectedId: (target: CenterTarget<K>) => string | undefined
  buildTarget: (selectedId?: string) => CenterTarget<K>
  createId?: string
}

export interface CenterNavigateOptions {
  history?: 'push' | 'replace'
}

export type CenterDialogNavigation<K extends CenterTargetKind, T extends { id: string }> = ReturnType<typeof useCenterDialogNavigation<K, T>>

export function useCenterDialogNavigation<K extends CenterTargetKind, T extends { id: string }>({
  kind, isSplit, items, readSelectedId, buildTarget, createId,
}: UseCenterDialogNavigationOptions<K, T>) {
  const target = useCenterTarget(kind, isSplit)
  const actions = useStoreActions()
  const selectedId = target !== null ? readSelectedId(target) : undefined
  const selectedItem = useMemo(
    () => (selectedId !== undefined ? (items.find((item) => item.id === selectedId) ?? null) : null),
    [items, selectedId],
  )
  const isCreating = createId !== undefined && selectedId === createId && selectedItem === null
  const isDialogOpen = isCreating || (selectedId !== undefined && selectedItem !== null)

  const navigate = useCallback(
    (next: ResolvedTarget, opts?: CenterNavigateOptions) => actions.openTarget(next, isSplit ? { split: true, ...opts } : opts),
    [actions, isSplit],
  )
  const select = (id: string) => navigate(buildTarget(id))
  const close = () => navigate(buildTarget())
  return {
    card: ({ id }: T) => ({ selected: selectedId === id, onSelect: () => select(id) }),
    dialog: { open: isDialogOpen, onClose: close },
    target, selectedId, selectedItem, isCreating, isDialogOpen, navigate,
    select, close,
    openCreate: () => { if (createId !== undefined) navigate(buildTarget(createId)) },
  }
}
