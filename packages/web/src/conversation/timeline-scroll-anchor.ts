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

function visibleEntry(scroller: HTMLElement) {
  const v = scroller.getBoundingClientRect()
  const x = v.left + v.width / 2
  for (const y of [v.top + Math.min(48, v.height / 4), v.top + v.height / 2, v.bottom - Math.min(24, v.height / 8)]) {
    const hit = scroller.ownerDocument.elementFromPoint?.(x, y)
    if (!(hit instanceof HTMLElement)) continue
    const row = hit.closest<HTMLElement>('[data-entry-id]')
    if (row && scroller.contains(row)) return { row, hit, viewportTop: v.top }
  }
}

export function captureTimelineScrollAnchor(scroller: HTMLElement): TimelineScrollAnchor | undefined {
  const entry = visibleEntry(scroller)
  if (!entry) return
  const { row } = entry
  const { top, bottom } = row.getBoundingClientRect()
  const { entryId, turnTailId } = row.dataset
  return { element: row, top, bottom, entryId, turnTailId }
}

export function captureReflowAnchor(scroller: HTMLElement) {
  const entry = visibleEntry(scroller)
  if (!entry) return
  const { row, hit, viewportTop } = entry
  const block = hit.closest<HTMLElement>('p, li, pre, tr, h1, h2, h3, h4, h5, h6')
  const element = block && row.contains(block) ? block : row
  const { height, top } = element.getBoundingClientRect()
  return { element, offset: top - viewportTop, height }
}

export function restoreReflowAnchor(scroller: HTMLElement, anchor: ReturnType<typeof captureReflowAnchor>) {
  if (!anchor || !scroller.contains(anchor.element)) return
  const rect = anchor.element.getBoundingClientRect()
  // Preserve a paragraph's top, or relative progress inside a block longer than the viewport.
  const offset = anchor.height > 0 && (anchor.offset < -scroller.clientHeight / 2 || -anchor.offset >= rect.height)
    ? anchor.offset * rect.height / anchor.height : anchor.offset
  const delta = rect.top - scroller.getBoundingClientRect().top - Math.min(scroller.clientHeight - 1, Math.max(1 - rect.height, offset))
  if (Math.abs(delta) > 1) scroller.scrollTop += delta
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
