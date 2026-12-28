import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { findVerticalScrollContainers, scrollListItemIntoView, useArrowItemNavigation, isPlainNavKey } from './roving-nav.js'
import { VirtualRows, type VirtualRowsHandle, type VirtualRowsProps } from './VirtualRows.js'

type Key = string | number

export interface VirtualGridSection<T> {
  key: string
  items: readonly T[]
  /** A collapsed or empty section still gets one row for its heading. */
  collapsed?: boolean
}

export interface VirtualGridRow<T, S extends VirtualGridSection<T> = VirtualGridSection<T>> {
  section: S
  first: boolean
  items: readonly T[]
}

export interface VirtualGridProps<T, S extends VirtualGridSection<T> = VirtualGridSection<T>> {
  sections: readonly S[]
  getItemKey: (item: T) => Key
  isDisabled?: (item: T) => boolean
  /** Unloaded cells reserve their column with a data-virtual-cell-placeholder element. */
  isLoaded?: (item: T) => boolean
  onWindowChange?: (window: { visible: readonly T[]; pinned: readonly T[]; anchor?: T; offset: number }) => void
  restorePosition?: { request: object; key: Key; sectionKey: string; offset: number; ready: boolean }
  minColumnWidth: number
  columnGap: number
  className?: string
  anchorKey?: string
  cardSelector: string
  triggerSelector: string
  actionSelector?: string
  pinnedKeys?: readonly Key[]
  estimateSize: (row: VirtualGridRow<T, S>) => number
  /** Render a single CSS grid row, including its heading on the first row of a section. */
  renderRow: (row: VirtualGridRow<T, S>, tabStop: T | undefined, index: number) => ReactNode
}

interface Cell { row: number; column: number }

/** One measured list for the entire grid, including short and collapsed sections. */
export function VirtualGrid<T, S extends VirtualGridSection<T> = VirtualGridSection<T>>({
  sections, getItemKey, isDisabled, isLoaded, onWindowChange, restorePosition, minColumnWidth, columnGap, className, anchorKey, cardSelector, triggerSelector,
  actionSelector, pinnedKeys, estimateSize, renderRow,
}: VirtualGridProps<T, S>): ReactNode {
  const stage = useRef<HTMLDivElement>(null)
  const api = useRef<VirtualRowsHandle>(null)
  const [columns, setColumns] = useState(1)
  useIsomorphicLayoutEffect(() => {
    const node = stage.current!
    const resize = (width: number) => {
      if (width > 0) setColumns(Math.max(1, Math.floor((width + columnGap) / (minColumnWidth + columnGap))))
    }
    resize(node.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => { for (const entry of entries) resize(entry.contentRect.width) })
    observer.observe(node)
    return () => observer.disconnect()
  }, [minColumnWidth, columnGap])

  const { rows, cells, itemCount } = useMemo(() => {
    const rows: VirtualGridRow<T, S>[] = []
    const cells = new Map<Key, Cell>()
    let itemCount = 0
    for (const section of sections) {
      itemCount += Math.max(1, section.items.length)
      const visible = section.collapsed ? [] : section.items
      for (let offset = 0; offset < Math.max(1, visible.length); offset += columns) {
        const items = visible.slice(offset, offset + columns)
        items.forEach((item, column) => cells.set(getItemKey(item), { row: rows.length, column }))
        rows.push({ section, first: offset === 0, items })
      }
    }
    return { rows, cells, itemCount }
  }, [sections, columns, getItemKey])

  const getRowKey = useCallback((index: number) => {
    const row = rows[index]!
    return row.first ? `section:${row.section.key}` : `row:${getItemKey(row.items[0]!)}`
  }, [rows, getItemKey])
  const [activeKey, setActiveKey] = useState<Key>()
  const pendingFocus = useRef<Key | undefined>(undefined)
  const focusedTrigger = useRef<Element | null>(null)
  const tabStop = useMemo(() => {
    const active = activeKey === undefined ? undefined : cells.get(activeKey)
    const item = active && rows[active.row]!.items[active.column]
    if (item !== undefined && !isDisabled?.(item) && (!isLoaded || isLoaded(item))) return item
    for (const row of rows) {
      const first = row.items.find(candidate => !isDisabled?.(candidate) && (!isLoaded || isLoaded(candidate)))
      if (first !== undefined) return first
    }
  }, [cells, rows, activeKey, isDisabled, isLoaded])
  const pinnedIndices = useMemo(() => {
    const pins = new Set<number>()
    if (tabStop !== undefined) pins.add(cells.get(getItemKey(tabStop))!.row)
    if (activeKey !== undefined && pendingFocus.current === activeKey) {
      const cell = cells.get(activeKey)
      if (cell) pins.add(cell.row)
    }
    for (const key of pinnedKeys ?? []) {
      const cell = cells.get(key)
      if (cell) pins.add(cell.row)
    }
    return [...pins]
  }, [cells, tabStop, activeKey, pinnedKeys, getItemKey])
  const cellSelector = isLoaded ? `${cardSelector}, [data-virtual-cell-placeholder]` : cardSelector
  const triggerAt = (row: number, column: number) => stage.current?.querySelector(`[data-grid-row="${row}"]`)
    ?.querySelectorAll(cellSelector)[column]?.querySelector<HTMLElement>(triggerSelector)
  const restoredRow = restorePosition && cells.get(restorePosition.key)?.row
  const restoredHeading = restorePosition && rows.findIndex(row => row.section.key === restorePosition.sectionKey)
  const restore = restorePosition?.ready ? {
    request: restorePosition.request, index: restoredRow ?? restoredHeading ?? -1, offset: restoredRow === undefined ? 0 : restorePosition.offset,
  } : undefined
  const windowed = itemCount > 60 || !!restorePosition
  const reportWindow = useCallback<NonNullable<VirtualRowsProps['onWindowChange']>>(({ start, end, pinned, offset }) => onWindowChange?.({
    visible: rows.slice(start, end + 1).flatMap(row => row.items),
    pinned: pinned.flatMap(index => rows[index]?.items ?? []), anchor: rows[start]?.items[0], offset,
  }), [rows, onWindowChange])
  useIsomorphicLayoutEffect(() => {
    if (windowed || !onWindowChange) return
    const node = stage.current!
    const scroller = findVerticalScrollContainers(node)[0]
    if (!scroller) return
    const report = () => {
      const top = scroller.getBoundingClientRect().top + scroller.clientTop
      const visible = [...node.children].flatMap(child => {
        const rect = child.getBoundingClientRect()
        return rect.height > 0 && rect.bottom > top && rect.top < top + scroller.clientHeight ? [{ child, top: rect.top }] : []
      })
      const first = visible[0]
      if (first) reportWindow({ start: Number(first.child.getAttribute('data-grid-row')),
        end: Number(visible.at(-1)!.child.getAttribute('data-grid-row')), pinned: pinnedIndices, offset: Math.max(0, top - first.top) })
    }
    report()
    scroller.addEventListener('scroll', report, { passive: true })
    return () => scroller.removeEventListener('scroll', report)
  }, [windowed, onWindowChange, reportWindow, pinnedIndices])

  useIsomorphicLayoutEffect(() => {
    // Changing the column count may move the focused card into a different React parent.
    const previous = focusedTrigger.current
    const doc = stage.current!.ownerDocument
    const restore = previous && !previous.isConnected && doc.activeElement === doc.body
    const key = pendingFocus.current ?? (restore ? activeKey : undefined)
    if (key === undefined) return
    const cell = cells.get(key)
    if (!cell) { pendingFocus.current = undefined; return }
    const trigger = triggerAt(cell.row, cell.column)
    if (!trigger) return
    pendingFocus.current = undefined
    trigger.focus({ preventScroll: true })
    scrollListItemIntoView(trigger)
  })

  // Horizontal movement through a card's own controls uses the same rules as ordinary lists.
  const actions = useArrowItemNavigation({ orientation: 'vertical', itemSelector: triggerSelector, rowSelector: cardSelector, rowActionSelector: actionSelector })
  const itemAt = (row: number, node: HTMLElement, target: EventTarget | null) => {
    const card = target instanceof Element && node.contains(target) ? target.closest(cardSelector) : null
    const column = card ? Array.from(node.querySelectorAll(cellSelector)).indexOf(card) : -1
    return rows[row]!.items[column]
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!isPlainNavKey(event)) return
    const { key, target } = event
    if (!(target instanceof Element) || !(target.closest(triggerSelector) || (actionSelector && target.closest(actionSelector)))) return
    // Menu triggers handle ArrowDown in React, after the native grid listener.
    if (key === 'ArrowDown' && target.closest('[aria-haspopup="menu"]')) return
    const node = target.closest<HTMLElement>('[data-grid-row]')
    if (!node || node.closest('[data-virtual-grid]') !== stage.current) return
    const row = Number(node.dataset.gridRow)
    const item = itemAt(row, node, target)
    if (item === undefined) return
    const { column } = cells.get(getItemKey(item))!
    const horizontal = key === 'ArrowLeft' || key === 'ArrowRight'
    if (horizontal) {
      actions.onKeyDown(event)
      if (event.defaultPrevented) return
    } else if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
    const step = key === 'ArrowUp' || key === 'ArrowLeft' || key === 'End' ? -1 : 1
    const start = key === 'Home' ? 0 : key === 'End' ? rows.length - 1 : horizontal ? row : row + step
    const preferred = key === 'Home' ? 0 : key === 'End' ? columns - 1 : column
    for (let index = start; index >= 0 && index < rows.length; index += step) {
      const items = rows[index]!.items
      let nearest = -1
      for (let i = 0; i < items.length; i++) {
        if ((horizontal && (i - column) * step <= 0) || isDisabled?.(items[i]!)) continue
        if (nearest < 0 || Math.abs(i - preferred) < Math.abs(nearest - preferred)) nearest = i
      }
      if (nearest >= 0) {
        event.preventDefault()
        const next = getItemKey(items[nearest]!)
        api.current?.scrollToIndex(index)
        if (next === activeKey) triggerAt(index, nearest)?.focus()
        else {
          pendingFocus.current = next
          setActiveKey(next)
        }
        return
      }
      if (horizontal) return
    }
  }

  // Portalled card actions bubble through their React owner, outside the grid.
  useIsomorphicLayoutEffect(() => {
    const node = stage.current!
    node.addEventListener('keydown', onKeyDown)
    return () => node.removeEventListener('keydown', onKeyDown)
  }, [onKeyDown])

  return (
    <div ref={stage} data-virtual-grid="" className={className} onBlurCapture={event => {
      focusedTrigger.current = null
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) pendingFocus.current = undefined
    }}>
      <VirtualRows
        apiRef={api}
        count={rows.length}
        threshold={windowed ? 0 : undefined}
        anchorKey={anchorKey}
        getKey={getRowKey}
        pinnedIndices={pinnedIndices}
        estimateSize={index => estimateSize(rows[index]!)}
        measureRow={isLoaded ? index => rows[index]!.items.every(isLoaded) : undefined}
        restorePosition={restore}
        onWindowChange={onWindowChange && reportWindow}
        renderRow={index => (
          <div data-grid-row={index} onFocusCapture={event => {
            const item = itemAt(index, event.currentTarget, event.target)
            focusedTrigger.current = event.target.closest(triggerSelector)
            if (item !== undefined) {
              pendingFocus.current = undefined
              setActiveKey(getItemKey(item))
            }
          }}>
            {renderRow(rows[index]!, tabStop, index)}
          </div>
        )}
      />
    </div>
  )
}
