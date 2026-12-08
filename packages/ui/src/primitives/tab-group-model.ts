import { Fragment, isValidElement, type ReactNode } from 'react'
import type { TabStripItem } from './tab-strip-model.js'

export interface TabGroupDescriptor {
  readonly id: string
  readonly label: string
  readonly itemKeys: ReadonlyArray<string>
}

export interface ResolvedTabDisplayGroup<G extends TabGroupDescriptor> {
  readonly group: G
  readonly items: TabStripItem[]
}

export interface BuildTabDisplayGroupsOptions<G extends TabGroupDescriptor> {
  /** Sort matched items within each group by their position in `items` rather than `group.itemKeys`. */
  readonly preserveItemOrder?: boolean
  /** Optional factory for an extra bucket holding unmatched items when >= 2 groups match. */
  readonly makeUngrouped?: (leftover: TabStripItem[]) => G
}

/** Order tabs with MRU keys surfaced first while preserving original relative order for remaining keys. */
export function orderTabsByMru(
  items: ReadonlyArray<TabStripItem>,
  mruKeys?: ReadonlyArray<string>,
): TabStripItem[] {
  if (mruKeys === undefined || mruKeys.length === 0 || items.length <= 1) return [...items]
  const rank = new Map<string, number>()
  for (let i = 0; i < mruKeys.length; i += 1) {
    const key = mruKeys[i]!
    if (!rank.has(key)) rank.set(key, i)
  }
  if (rank.size === 0) return [...items]
  return [...items].sort((a, b) => {
    const ra = rank.get(a.key)
    const rb = rank.get(b.key)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return 0
  })
}

/** Partition `items` into semantic groups only when `items.length >= threshold` and >= 2 groups are non-empty. */
export function buildTabDisplayGroups<G extends TabGroupDescriptor>(
  items: ReadonlyArray<TabStripItem>,
  groups: ReadonlyArray<G> | undefined,
  threshold = 4,
  options?: BuildTabDisplayGroupsOptions<G>,
): Array<ResolvedTabDisplayGroup<G>> {
  if (groups === undefined || groups.length < 2 || items.length < threshold) return []
  const byKey = new Map<string, TabStripItem>()
  const rankByKey = new Map<string, number>()
  items.forEach((item, idx) => {
    byKey.set(item.key, item)
    rankByKey.set(item.key, idx)
  })
  const assigned = new Set<string>()
  const resolved: Array<ResolvedTabDisplayGroup<G>> = []
  for (const group of groups) {
    const matched: TabStripItem[] = []
    for (const key of group.itemKeys) {
      if (assigned.has(key)) continue
      const item = byKey.get(key)
      if (item !== undefined) {
        assigned.add(key)
        matched.push(item)
      }
    }
    if (matched.length > 0) {
      if (options?.preserveItemOrder === true) {
        matched.sort((a, b) => (rankByKey.get(a.key) ?? 0) - (rankByKey.get(b.key) ?? 0))
      }
      resolved.push({ group, items: matched })
    }
  }
  if (resolved.length < 2) return []
  if (options?.makeUngrouped !== undefined) {
    const leftover = items.filter((item) => !assigned.has(item.key))
    if (leftover.length > 0) {
      resolved.push({ group: options.makeUngrouped(leftover), items: leftover })
    }
  }
  return resolved
}

/** Returns true when a React menu-items tree contains at least one renderable child (unwrapping Fragments). */
export function hasRenderableMenuItems(node: ReactNode): boolean {
  if (node === undefined || node === null || typeof node === 'boolean') return false
  if (typeof node === 'string') return node.trim() !== ''
  if (Array.isArray(node)) {
    return node.some((child) => hasRenderableMenuItems(child))
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
    return hasRenderableMenuItems(node.props.children)
  }
  return true
}
