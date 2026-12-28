import { Fragment, useCallback, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'

type RowKey = string | number
export interface VirtualRowsHandle {
  scrollToIndex(index: number, align?: 'auto' | 'start' | 'center' | 'end'): void
}

export interface VirtualRowsProps {
  count: number
  getKey: (index: number) => RowKey
  estimateSize: (index: number) => number
  renderRow: (index: number) => ReactNode
  scrollRef?: RefObject<HTMLElement | null>
  apiRef?: Ref<VirtualRowsHandle>
  /** Extra rows hosting an editor, overlay trigger or keyboard destination. */
  pinnedIndices?: readonly number[]
  threshold?: number
  overscan?: number
  gap?: number
  className?: string
  /** Preserve the leading visible key when the order changes inside the same list. */
  anchorKey?: string
  /** An unloaded row uses its last measurement or estimate until its content returns. */
  measureRow?: (index: number) => boolean
  onWindowChange?: (window: { start: number; end: number; pinned: readonly number[]; offset: number }) => void
  restorePosition?: { request: object; index: number; offset: number }
}

function scrollParent(node: HTMLElement | null) {
  for (let parent = node?.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return node?.parentElement ?? null
}

/** Keep the original markup and CSS layout for short, static collections. */
export function VirtualRows(props: VirtualRowsProps) {
  if (props.count > (props.threshold ?? 60)) return <WindowedRows {...props} />
  return <>{Array.from({ length: props.count }, (_, index) => <Fragment key={props.getKey(index)}>{props.renderRow(index)}</Fragment>)}</>
}

function WindowedRows({ count, getKey, estimateSize, renderRow, scrollRef, apiRef, pinnedIndices, gap = 0, overscan = 10, className, anchorKey, measureRow, onWindowChange, restorePosition }: VirtualRowsProps) {
  'use no memo' // TanStack Virtual updates the same instance on every scroll.
  const container = useRef<HTMLDivElement>(null)
  const getScrollElement = useCallback(() => scrollRef?.current ?? scrollParent(container.current), [scrollRef])
  const [margin, setMargin] = useState(0)
  // The list may follow a toolbar, collapsible group or another virtual region inside one scroller.
  useIsomorphicLayoutEffect(() => {
    const node = container.current
    const scroller = getScrollElement()
    if (!node || !scroller) return
    const measure = () => {
      if (scroller.clientHeight) setMargin(Math.round(node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop + scroller.scrollTop))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    for (let el: HTMLElement | null = node; el && el !== scroller; el = el.parentElement) {
      if (el.parentElement) observer.observe(el.parentElement)
    }
    return () => observer.disconnect()
  }, [getScrollElement, getKey])

  const [engaged, setEngaged] = useState<{ key: RowKey; index: number }>()
  const retain = (target: EventTarget) => {
    const row = target instanceof Element && target.closest<HTMLElement>('[data-virtual-index]')
    if (row && row.parentElement === container.current) {
      const index = Number(row.dataset.virtualIndex)
      if (engaged?.key !== getKey(index)) setEngaged({ key: getKey(index), index })
    }
  }
  const pins = useMemo(() => {
    const extras = new Set(pinnedIndices?.filter(i => i >= 0 && i < count))
    if (engaged !== undefined) {
      if (engaged.index < count && getKey(engaged.index) === engaged.key) extras.add(engaged.index)
      else for (let i = 0; i < count; i++) if (getKey(i) === engaged.key) { extras.add(i); break }
    }
    return [...extras]
  }, [count, getKey, engaged, pinnedIndices])
  const rangeExtractor = useMemo(() => !pins.length ? defaultRangeExtractor :
    (range: Range) => [...new Set([...defaultRangeExtractor(range), ...pins])].sort((a, b) => a - b), [pins])
  // oxlint-disable-next-line react/incompatible-library -- Confine the mutable virtualizer to this uncompiled boundary.
  const virtual = useVirtualizer<HTMLElement, HTMLDivElement, RowKey>({
    count, getScrollElement, estimateSize, getItemKey: getKey, overscan, gap, scrollMargin: margin, rangeExtractor,
    indexAttribute: 'data-virtual-index', initialRect: { width: 0, height: 720 },
  })
  useImperativeHandle(apiRef, () => ({
    scrollToIndex(index, align = 'auto') {
      if (index >= 0 && index < count) virtual.scrollToIndex(index, { align })
    },
  }), [virtual, count])
  const anchor = useRef<{ scope: string; key: RowKey; index: number; start: number; offset: number }>(undefined)
  const items = virtual.getVirtualItems()
  const restored = useRef<object>(undefined)
  useIsomorphicLayoutEffect(() => {
    const reportWindow = () => {
      if (!onWindowChange || !virtual.scrollElement?.clientHeight) return
      // A programmatic write takes effect before the native scroll event updates Virtual's range.
      const top = virtual.scrollElement.scrollTop
      const first = virtual.getVirtualItemForOffset(top)
      const last = virtual.getVirtualItemForOffset(top + virtual.scrollElement.clientHeight - 1)
      if (first && last) onWindowChange({ start: first.index, end: last.index, pinned: pins, offset: Math.max(0, top - first.start) })
    }
    if (restorePosition && restorePosition.index >= 0 && restored.current !== restorePosition.request && virtual.scrollElement) {
      const measurement = virtual.getOffsetForIndex(restorePosition.index, 'start')
      if (measurement) {
        restored.current = restorePosition.request
        virtual.scrollToOffset(measurement[0] + restorePosition.offset)
        anchor.current = undefined
        reportWindow()
        return
      }
    }
    const previous = anchor.current
    const top = virtual.scrollOffset ?? 0
    if (anchorKey !== undefined && previous?.scope === anchorKey && top === previous.offset && top > margin) {
      // Only follow nearby shifts. Moving the leading item itself (pinning, status change)
      // must not send the reader across the entire list.
      const retained = items.find(item => item.key === previous.key)
      if (retained && Math.abs(retained.index - previous.index) <= overscan && retained.index !== previous.index && retained.start !== previous.start) {
        virtual.scrollBy(retained.start - previous.start)
      }
    }
    const range = virtual.range
    const first = range && items.find(item => item.index === range.startIndex)
    anchor.current = first && anchorKey !== undefined ? { scope: anchorKey, key: first.key, index: first.index, start: first.start, offset: top } : undefined
    reportWindow()
  })
  return <div ref={container} className={`helmx-virtual-rows${className ? ` ${className}` : ''}`} style={{ height: virtual.getTotalSize() }}
    onFocusCapture={event => retain(event.target)} onPointerDownCapture={event => retain(event.target)} onContextMenuCapture={event => retain(event.target)}>
    {items.map(item => {
      const measured = !measureRow || measureRow(item.index)
      return <div key={measured ? item.key : `unmeasured:${item.key}`} ref={measured ? virtual.measureElement : undefined} data-virtual-index={item.index}
        style={{ top: item.start - margin }}>{renderRow(item.index)}</div>
    })}
  </div>
}
