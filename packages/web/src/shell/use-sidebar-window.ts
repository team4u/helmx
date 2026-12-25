import { useCallback, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { isImeComposingEvent, useIsomorphicLayoutEffect, type VirtualRowsHandle } from '@helmx/ui'

interface SidebarEntry { key: string | number; disabled?: boolean }

/** Navigate the expanded model. The DOM may contain a distant, retained menu row beside the viewport. */
export function useSidebarWindow(rows: readonly SidebarEntry[], container: RefObject<HTMLElement | null>, selector: string) {
  const apiRef = useRef<VirtualRowsHandle>(null)
  const [pending, setPending] = useState<SidebarEntry['key']>()
  const pendingIndex = pending === undefined ? -1 : rows.findIndex(row => row.key === pending)
  // Switching back to nested markup would unmount the focused section on collapse.
  const [enabled, setEnabled] = useState(rows.length > 60)
  if (!enabled && rows.length > 60) setEnabled(true)
  const getKey = useCallback((index: number) => rows[index]!.key, [rows])
  const focusIndex = (index: number) => {
    const row = rows[index]
    if (enabled && row && !row.disabled) setPending(row.key)
  }
  useIsomorphicLayoutEffect(() => {
    if (pending === undefined) return
    if (pendingIndex >= 0) {
      const row = container.current?.querySelector<HTMLElement>(`[data-virtual-index="${pendingIndex}"]`)
      const target = row?.querySelector<HTMLElement>(selector)
      if (target) {
        apiRef.current?.scrollToIndex(pendingIndex)
        target.focus({ preventScroll: true })
      }
    }
    setPending(undefined)
  }, [pending, pendingIndex, container, selector])
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!enabled || event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const { key, target } = event
    if (!(target instanceof Element) || target.closest('input:not([type="checkbox"]), textarea, [contenteditable="true"]') || !event.currentTarget.contains(target)) return
    const index = target.closest<HTMLElement>('[data-virtual-index]')?.dataset.virtualIndex
    if (index === undefined || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
    const step = key === 'ArrowUp' || key === 'End' ? -1 : 1
    let next = key === 'Home' ? 0 : key === 'End' ? rows.length - 1 : Number(index) + step
    while (rows[next]?.disabled) next += step
    event.preventDefault()
    focusIndex(next)
  }
  return { enabled, apiRef, getKey, focusIndex, onKeyDown, pendingIndex }
}
