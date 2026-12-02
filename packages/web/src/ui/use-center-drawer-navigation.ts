/**
 * Shared drawer navigation for the five System Centers: the one mechanism
 * behind "list target -> selected item -> detail drawer" plus the pane split
 * toggle. A center brings its own target shape (`kind`, `buildTarget`,
 * `readSelectedId`) and keeps its tabs, scopes and filters to itself; nothing
 * here knows about providers, skills or tabs.
 *
 * - `target` is the center's target in the pane it is rendered in (the split
 *   pane under `isSplit`), `null` when that pane shows another kind;
 * - `selectedId` / `selectedItem` resolve the target against the current list;
 *   `createId` is the reserved path segment that opens the create drawer;
 * - `select` / `openCreate` / `close` / `navigate` always address this pane, so
 *   the split option is applied in exactly one place;
 * - the split toggle mirrors the current target into the right pane (so tabs and
 *   sub-details survive the split), falling back to the bare list target when
 *   the pane shows no center target.
 *
 * Pure `.ts` hook module (Fast Refresh friendly).
 */
import { useCallback, useMemo } from 'react'
import { useLocationTargets, useStoreActions } from '../lib/store-context.js'
import type { CENTER_TARGETS, ResolvedTarget } from '../lib/types.js'
import { usePaneSplitToggle } from './use-pane-split-toggle.js'

export type CenterTargetKind = (typeof CENTER_TARGETS)[number]

export type CenterTarget<K extends CenterTargetKind> = Extract<ResolvedTarget, { kind: K }>

/** The center's target in the pane it is rendered in (split pane under `isSplit`); `null` when that pane shows another kind. */
export function useCenterTarget<K extends CenterTargetKind>(kind: K, isSplit: boolean): CenterTarget<K> | null {
  const { primaryTarget, rightTarget } = useLocationTargets()
  const active = isSplit ? rightTarget : primaryTarget
  return active !== null && active.kind === kind ? (active as CenterTarget<K>) : null
}

export interface UseCenterDrawerNavigationOptions<K extends CenterTargetKind, T extends { id: string }> {
  kind: K
  isSplit: boolean
  onCloseSplit?: () => void
  /** List the selected id resolves against. */
  items: ReadonlyArray<T>
  /** Reads the selected item id out of the center target (`undefined` = nothing selected). */
  readSelectedId: (target: CenterTarget<K>) => string | undefined
  /** Builds the center target, optionally selecting an item (no id = the bare list target). */
  buildTarget: (selectedId?: string) => CenterTarget<K>
  /** Reserved path segment that opens the create drawer instead of an item. */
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
  /** No-op for centers without `createId`. */
  openCreate: () => void
  close: () => void
  /** Navigates this center's pane (e.g. tab or scope switches, cross-center jumps). */
  navigate: (target: ResolvedTarget, opts?: CenterNavigateOptions) => void
  isSplitActive: boolean
  toggleSplit: () => void
}

export function useCenterDrawerNavigation<K extends CenterTargetKind, T extends { id: string }>({
  kind,
  isSplit,
  onCloseSplit,
  items,
  readSelectedId,
  buildTarget,
  createId,
}: UseCenterDrawerNavigationOptions<K, T>): CenterDrawerNavigation<K, T> {
  const target = useCenterTarget(kind, isSplit)
  const actions = useStoreActions()

  const selectedId = target !== null ? readSelectedId(target) : undefined
  const selectedItem = useMemo(
    () => (selectedId !== undefined ? (items.find((item) => item.id === selectedId) ?? null) : null),
    [items, selectedId],
  )
  // The create segment only means "create" while no list item claims that id.
  const isCreating = createId !== undefined && selectedId === createId && selectedItem === null
  const isDrawerOpen = isCreating || (selectedId !== undefined && selectedItem !== null)

  const navigate = useCallback(
    (next: ResolvedTarget, opts?: CenterNavigateOptions): void => {
      actions.openTarget(next, isSplit ? { split: true, ...opts } : opts)
    },
    [actions, isSplit],
  )
  const select = (id: string): void => {
    navigate(buildTarget(id))
  }
  const openCreate = (): void => {
    if (createId !== undefined) navigate(buildTarget(createId))
  }
  const close = (): void => {
    navigate(buildTarget())
  }

  const { isSplitActive, toggleSplit } = usePaneSplitToggle({
    isSplit,
    onCloseSplit,
    getSplitTarget: () => target ?? buildTarget(),
  })

  return {
    target,
    selectedId,
    selectedItem,
    isCreating,
    isDrawerOpen,
    select,
    openCreate,
    close,
    navigate,
    isSplitActive,
    toggleSplit,
  }
}
