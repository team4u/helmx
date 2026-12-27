import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'

export function getOutlineHeadingParents<T extends { level: number }>(headings: readonly T[]): Array<{ heading: T; parent: T | undefined }> {
  const ancestors: T[] = []
  return headings.map((heading) => {
    while (ancestors.length > 0 && ancestors.at(-1)!.level >= heading.level) ancestors.pop()
    const parent = ancestors.at(-1)
    ancestors.push(heading)
    return { heading, parent }
  })
}

interface OutlineTreeNode { id: string; parentId?: string }

export interface OutlineTreeItem<T extends OutlineTreeNode = OutlineTreeNode> {
  node: T
  depth: number
  parentId?: string
  firstChildId?: string
  expanded?: boolean
}

/** Keep order supplied by the caller, including siblings interleaved with descendants. */
export function useOutlineTree<T extends OutlineTreeNode>(
  nodes: readonly T[],
  { matches, open, activeId, listRef, page }: {
    matches?: ReadonlySet<string>; open: boolean; activeId?: string; listRef: RefObject<HTMLElement | null>
    /** A replacement page discards disclosure state for nodes that are no longer retained. */
    page?: object
  },
) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const [openedPath, setOpenedPath] = useState<ReadonlySet<string> | undefined>(undefined)
  useLayoutEffect(() => {
    if (page === undefined) return
    setCollapsed(previous => previous.size ? new Set() : previous)
    setOpenedPath(undefined)
  }, [page])
  const openingSettled = useRef(false)
  const cancelOpeningScroll = useCallback(() => { openingSettled.current = true }, [])
  const { rows, byId, visibleById } = useMemo(() => {
    const byId = new Map<string, OutlineTreeItem<T>>()
    for (const node of nodes) {
      const parent = node.parentId === undefined ? undefined : byId.get(node.parentId)
      const depth = parent === undefined ? 0 : parent.depth + 1
      const item: OutlineTreeItem<T> = { node, depth, parentId: parent?.node.id }
      byId.set(node.id, item)
      if (parent !== undefined) parent.firstChildId ??= node.id
    }
    const parentOf = (item: OutlineTreeItem<T>) => item.parentId === undefined ? undefined : byId.get(item.parentId)
    const included = new Set<string>()
    if (matches !== undefined) {
      for (const id of matches) {
        for (let item = byId.get(id); item !== undefined && !included.has(item.node.id); item = parentOf(item)) {
          included.add(item.node.id)
        }
      }
    }
    const visibleById = new Map<string, OutlineTreeItem<T>>()
    for (const item of byId.values()) {
      const { node, parentId, firstChildId } = item
      const visibleParent = parentId === undefined ? undefined : visibleById.get(parentId)
      if (matches !== undefined ? !included.has(node.id) : parentId !== undefined && visibleParent?.expanded !== true) continue
      const expanded = matches !== undefined || firstChildId === undefined ? undefined : (!collapsed.has(node.id) || openedPath?.has(node.id) === true)
      visibleById.set(node.id, { ...item, firstChildId: matches === undefined ? firstChildId : undefined, expanded })
      if (matches !== undefined && visibleParent !== undefined) {
        visibleParent.firstChildId ??= node.id
        visibleParent.expanded = true
      }
    }
    return { rows: [...visibleById.values()], byId, visibleById }
  }, [nodes, matches, collapsed, openedPath])

  let currentId = activeId
  if (matches !== undefined && !matches.has(currentId ?? '')) currentId = undefined
  while (currentId !== undefined && !visibleById.has(currentId)) currentId = byId.get(currentId)?.parentId

  useLayoutEffect(() => {
    if (!open) {
      openingSettled.current = false
      setOpenedPath(undefined)
      return
    }
    if (openingSettled.current || openedPath !== undefined || matches !== undefined || activeId === undefined || !byId.has(activeId)) return
    const path = new Set<string>()
    for (let id = byId.get(activeId)?.parentId; id !== undefined; id = byId.get(id)?.parentId) path.add(id)
    setOpenedPath(path)
  }, [open, openedPath, matches, activeId, byId])

  useEffect(() => {
    if (!open || matches !== undefined || openedPath === undefined || currentId === undefined || openingSettled.current) return
    const frame = requestAnimationFrame(() => {
      if (openingSettled.current) return
      const list = listRef.current
      const row = list?.querySelector<HTMLElement>('[aria-current="location"]')
      if (!list || !row) return
      const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - list.clientTop
      list.scrollTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, Math.round(top + (row.getBoundingClientRect().height - list.clientHeight) / 2)))
      openingSettled.current = true
    })
    return () => cancelAnimationFrame(frame)
  }, [open, matches, openedPath, currentId, listRef])

  const toggle = (id: string): void => {
    cancelOpeningScroll()
    if (openedPath?.has(id)) {
      const next = new Set(openedPath)
      next.delete(id)
      setOpenedPath(next)
      if (collapsed.has(id)) return
    }
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  return { rows, currentId, toggle, cancelOpeningScroll }
}

/** The reading line is relative to the actual content scroller, including nested panes. */
export function getOutlineReadingLine(scroller: HTMLElement): number | undefined {
  const { clientHeight, clientTop, scrollTop, scrollHeight } = scroller
  if (clientHeight <= 0) return undefined
  const top = scroller === scroller.ownerDocument.scrollingElement ? 0 : scroller.getBoundingClientRect().top + clientTop
  if (scrollTop <= 1) return top
  if (scrollHeight - scrollTop - clientHeight <= 1) return top + clientHeight - 1
  return top + clientHeight / 4
}

/** Ordered content anchors allow lookup without measuring the entire timeline on each scroll. */
export function findOutlineReadingIndex(count: number, topAt: (index: number) => number, line: number): number {
  let low = 0, high = count
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2)
    if (topAt(middle) <= line) low = middle + 1
    else high = middle
  }
  return low - 1
}

/** Keep a clicked jump anchored through smooth scrolling until direct scroll input. */
export function listenForOutlineScrollInput(scroller: EventTarget, release: () => void): () => void {
  const onPointerDown = (event: Event): void => { if ((event as PointerEvent).pointerType === 'mouse') release() }
  const onKeyDown = (event: Event): void => {
    const { key, target, defaultPrevented } = event as KeyboardEvent
    if (defaultPrevented || (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]'))) return
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(key)) release()
  }
  scroller.addEventListener('wheel', release, { passive: true })
  scroller.addEventListener('touchmove', release, { passive: true })
  scroller.addEventListener('pointerdown', onPointerDown, { passive: true })
  scroller.addEventListener('keydown', onKeyDown)
  return () => {
    scroller.removeEventListener('wheel', release)
    scroller.removeEventListener('touchmove', release)
    scroller.removeEventListener('pointerdown', onPointerDown)
    scroller.removeEventListener('keydown', onKeyDown)
  }
}
