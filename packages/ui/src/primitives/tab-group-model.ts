import { Fragment, isValidElement, useEffect, useRef, type ReactNode } from 'react'
import type { TabStripItem } from './tab-strip-model.js'

export interface TabGroupDescriptor { readonly id: string; readonly label: string; readonly itemKeys: ReadonlyArray<string> }
export interface ResolvedTabDisplayGroup<G extends TabGroupDescriptor> { readonly group: G; readonly items: TabStripItem[] }
export interface BuildTabDisplayGroupsOptions<G extends TabGroupDescriptor> {
  readonly allowSingleGroup?: boolean
  readonly preserveItemOrder?: boolean
  readonly makeUngrouped?: (leftover: TabStripItem[]) => G
}

/** Partition `items` into semantic groups only when `items.length >= threshold` and enough groups are non-empty. */
export function buildTabDisplayGroups<G extends TabGroupDescriptor>(
  items: ReadonlyArray<TabStripItem>,
  groups: ReadonlyArray<G> | undefined,
  threshold = 4,
  options?: BuildTabDisplayGroupsOptions<G>,
): Array<ResolvedTabDisplayGroup<G>> {
  const minGroups = options?.allowSingleGroup ? 1 : 2
  if (!groups || groups.length < minGroups || items.length < threshold) return []
  const byKey = new Map(items.map((item) => [item.key, item]))
  const rankByKey = new Map(items.map((item, idx) => [item.key, idx]))
  const assigned = new Set<string>()
  const resolved: Array<ResolvedTabDisplayGroup<G>> = []
  for (const group of groups) {
    const matched: TabStripItem[] = []
    for (const key of group.itemKeys) {
      if (assigned.has(key)) continue
      const item = byKey.get(key)
      if (item !== undefined) { assigned.add(key); matched.push(item) }
    }
    if (matched.length > 0) {
      if (options?.preserveItemOrder) matched.sort((a, b) => (rankByKey.get(a.key) ?? 0) - (rankByKey.get(b.key) ?? 0))
      resolved.push({ group, items: matched })
    }
  }
  if (resolved.length < minGroups) return []
  if (options?.makeUngrouped) {
    const leftover = items.filter((item) => !assigned.has(item.key))
    if (leftover.length > 0) resolved.push({ group: options.makeUngrouped(leftover), items: leftover })
  }
  return resolved
}

/** Returns true when a React menu-items tree contains at least one renderable child (unwrapping Fragments). */
export function hasRenderableMenuItems(node: ReactNode): boolean {
  if (node === undefined || node === null || typeof node === 'boolean') return false
  if (typeof node === 'string') return node.trim() !== ''
  if (Array.isArray(node)) return node.some(hasRenderableMenuItems)
  if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) return hasRenderableMenuItems(node.props.children)
  return true
}

/** Dismiss transient overlays on browser back/forward or hash navigation. */
export function useNavigationDismiss(active: boolean, onDismiss: () => void): void {
  const ref = useRef(onDismiss)
  ref.current = onDismiss
  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    const handle = (): void => ref.current()
    window.addEventListener('popstate', handle)
    window.addEventListener('hashchange', handle)
    return () => { window.removeEventListener('popstate', handle); window.removeEventListener('hashchange', handle) }
  }, [active])
}

export function isMobileOrCoarseViewport(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 680px)').matches) return true
  }
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 680
}
