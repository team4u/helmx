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

export interface UseCenterDrawerNavigationOptions<K extends CenterTargetKind, T extends { id: string }> {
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

export interface CenterDrawerNavigation<K extends CenterTargetKind, T> {
  target: CenterTarget<K> | null
  selectedId: string | undefined
  selectedItem: T | null
  isCreating: boolean
  isDrawerOpen: boolean
  select: (id: string) => void
  openCreate: () => void
  close: () => void
  navigate: (target: ResolvedTarget, opts?: CenterNavigateOptions) => void
}

export function useCenterDrawerNavigation<K extends CenterTargetKind, T extends { id: string }>({
  kind, isSplit, items, readSelectedId, buildTarget, createId,
}: UseCenterDrawerNavigationOptions<K, T>): CenterDrawerNavigation<K, T> {
  const target = useCenterTarget(kind, isSplit)
  const actions = useStoreActions()
  const selectedId = target !== null ? readSelectedId(target) : undefined
  const selectedItem = useMemo(
    () => (selectedId !== undefined ? (items.find((item) => item.id === selectedId) ?? null) : null),
    [items, selectedId],
  )
  const isCreating = createId !== undefined && selectedId === createId && selectedItem === null
  const isDrawerOpen = isCreating || (selectedId !== undefined && selectedItem !== null)

  const navigate = useCallback(
    (next: ResolvedTarget, opts?: CenterNavigateOptions) => actions.openTarget(next, isSplit ? { split: true, ...opts } : opts),
    [actions, isSplit],
  )
  return {
    target, selectedId, selectedItem, isCreating, isDrawerOpen, navigate,
    select: (id) => navigate(buildTarget(id)),
    openCreate: () => { if (createId !== undefined) navigate(buildTarget(createId)) },
    close: () => navigate(buildTarget()),
  }
}
