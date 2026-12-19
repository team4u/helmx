/** Preserve one visible timeline row across content insertion above the viewport. */
export interface TimelineScrollAnchor {
  element: HTMLElement
  top: number
  bottom?: number
  entryId?: string
  turnTailId?: string
}

function findAnchor(scroller: HTMLElement, selector: string, key: 'entryId' | 'turnTailId', expected?: string): HTMLElement | undefined {
  if (expected === undefined) return undefined
  for (const el of scroller.querySelectorAll<HTMLElement>(selector)) {
    if (el.dataset[key] === expected) return el
  }
  return undefined
}

export function captureTimelineScrollAnchor(scroller: HTMLElement): TimelineScrollAnchor | undefined {
  const v = scroller.getBoundingClientRect()
  const x = v.left + v.width / 2
  for (const y of [v.top + Math.min(48, v.height / 4), v.top + v.height / 2, v.bottom - Math.min(24, v.height / 8)]) {
    const hit = scroller.ownerDocument.elementFromPoint?.(x, y)
    const row = hit instanceof HTMLElement ? hit.closest<HTMLElement>('[data-entry-id]') : null
    if (row !== null && scroller.contains(row)) {
      const rect = row.getBoundingClientRect()
      const { entryId, turnTailId } = row.dataset
      return {
        element: row,
        top: rect.top,
        bottom: rect.bottom,
        ...(entryId !== undefined ? { entryId } : {}),
        ...(turnTailId !== undefined ? { turnTailId } : {}),
      }
    }
  }
  return undefined
}

export function restoreTimelineScrollAnchor(scroller: HTMLElement, anchor: TimelineScrollAnchor | undefined): void {
  if (anchor === undefined) return
  const wasConnected = anchor.element.isConnected && scroller.contains(anchor.element)
  const target = wasConnected
    ? anchor.element
    : findAnchor(scroller, '[data-turn-tail-id]', 'turnTailId', anchor.turnTailId) ??
      findAnchor(scroller, '[data-entry-id]', 'entryId', anchor.entryId)
  if (target === undefined) return
  const rect = target.getBoundingClientRect()
  // Anchor by `bottom` only when remounted or head-prepended into the same turn (not SSE tail append).
  const headPrepended =
    anchor.turnTailId !== undefined &&
    anchor.bottom !== undefined &&
    target.dataset.turnTailId === anchor.turnTailId &&
    (!wasConnected || (anchor.entryId !== undefined && target.dataset.entryId !== anchor.entryId))
  const delta = headPrepended && anchor.bottom !== undefined ? rect.bottom - anchor.bottom : rect.top - anchor.top
  if (Math.abs(delta) > 1) scroller.scrollTop += delta
}
