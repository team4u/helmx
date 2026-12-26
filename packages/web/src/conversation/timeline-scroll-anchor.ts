export interface AnswerPosition {
  key: string
  offset: number
  height: number
  width: number
}

/** Keep the row as a fallback when a partial turn gains a new head or loses its answer. */
export interface TimelineScrollAnchor {
  element: HTMLElement
  top: number
  bottom?: number
  viewportTop: number
  entryId?: string
  turnTailId?: string
  answer?: { element: HTMLElement; position: AnswerPosition }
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
    const row = hit?.closest<HTMLElement>('[data-entry-id]')
    if (hit && row && scroller.contains(row)) {
      const answer = hit.closest<HTMLElement>('.msg-ai-block [data-answer-block]')
      return { row, hit, viewportTop: v.top, answer: answer && row.contains(answer) ? answer : undefined }
    }
  }
}

function captureAnswer(element: HTMLElement | undefined, viewportTop: number) {
  if (!element) return
  const key = element.dataset.answerBlock
  if (!key) return
  const { top, height, width } = element.getBoundingClientRect()
  if (height > 0) return { element, position: { key, offset: top - viewportTop, height, width } }
}

export function captureTimelineScrollAnchor(scroller: HTMLElement, mode: 'live' | 'reading' = 'live'): TimelineScrollAnchor | undefined {
  const entry = visibleEntry(scroller)
  if (!entry) return
  const { row } = entry
  const { top, bottom } = row.getBoundingClientRect()
  const { entryId, turnTailId } = row.dataset
  let answer = captureAnswer(entry.answer, entry.viewportTop)
  // The reading line can fall in the summary or a gap above a short card. Only look within this turn on save.
  if (mode === 'reading' && !answer && entry.hit.closest('.msg-ai-block')) {
    for (const block of row.querySelectorAll<HTMLElement>('.msg-ai-block [data-answer-block]')) {
      const candidate = captureAnswer(block, entry.viewportTop)
      if (!candidate) continue
      const { offset, height } = candidate.position
      if (offset >= scroller.clientHeight) break
      if (offset + height > 0) { answer = candidate; break }
    }
  }
  return { element: row, top, bottom, viewportTop: entry.viewportTop, entryId, turnTailId, answer }
}

export function resolveAnswerAnchor(row: HTMLElement, position: AnswerPosition, previous?: HTMLElement) {
  const element = previous && row.contains(previous) ? previous
    : Array.from(row.querySelectorAll<HTMLElement>('.msg-ai-block > [data-answer-block]')).find(el => el.dataset.answerBlock === position.key)
  if (!element) return
  const rect = element.getBoundingClientRect()
  if (rect.height > 0) return { element, rect }
}

export function captureReflowAnchor(scroller: HTMLElement) {
  const entry = visibleEntry(scroller)
  if (!entry) return
  const { row, hit, viewportTop, answer } = entry
  const block = hit.closest<HTMLElement>('p, li, pre, tr, h1, h2, h3, h4, h5, h6')
  const element = block && row.contains(block) ? block : answer ?? row
  const { height, top } = element.getBoundingClientRect()
  // Leave a visible disclosure above the answer in place when the reader expands it.
  const answerTop = element === answer ? top : answer?.getBoundingClientRect().top
  const insideAnswer = answerTop !== undefined && answerTop <= viewportTop
  return { element, offset: top - viewportTop, height, insideAnswer, scrollTop: scroller.scrollTop }
}

export function readingOffset(viewportHeight: number, height: number, offset: number, previousHeight?: number) {
  // Preserve a paragraph's top, or relative progress inside a block longer than the viewport.
  const adjusted = previousHeight && (offset < -viewportHeight / 2 || -offset >= height)
    ? offset * height / previousHeight : offset
  return Math.min(viewportHeight - 1, Math.max(1 - height, adjusted))
}

// Both native scroll anchoring and the pane itself can move between measurements.
export function alignViewportOffset(scroller: HTMLElement, edge: number, offset: number, tolerance = 1) {
  const delta = edge - scroller.getBoundingClientRect().top - offset
  if (Math.abs(delta) > tolerance) scroller.scrollTop += delta
}

export function restoreReflowAnchor(scroller: HTMLElement, anchor: ReturnType<typeof captureReflowAnchor>, widthChanged = true) {
  if (!anchor || !scroller.contains(anchor.element)) return
  // Height-only changes may be streaming appends. Never scale progress or undo a scroll in flight.
  if (!widthChanged && (!anchor.insideAnswer || anchor.scrollTop !== scroller.scrollTop)) return
  const rect = anchor.element.getBoundingClientRect()
  if (rect.height <= 0) return
  const offset = widthChanged ? readingOffset(scroller.clientHeight, rect.height, anchor.offset, anchor.height) : anchor.offset
  alignViewportOffset(scroller, rect.top, offset)
}

export function restoreTimelineScrollAnchor(scroller: HTMLElement, anchor: TimelineScrollAnchor | undefined): void {
  if (anchor === undefined) return
  const wasConnected = anchor.element.isConnected && scroller.contains(anchor.element)
  const target = wasConnected
    ? anchor.element
    : (anchor.entryId?.startsWith('turn:') ? undefined : findAnchor(scroller, '[data-turn-tail-id]', 'turnTailId', anchor.turnTailId)) ??
      findAnchor(scroller, '[data-entry-id]', 'entryId', anchor.entryId)
  if (target === undefined) return
  // A newly loaded turn head can renumber the answer blocks. Keep the existing tail compensation then.
  if (anchor.answer && target.dataset.entryId === anchor.entryId) {
    const { position, element } = anchor.answer
    const answer = resolveAnswerAnchor(target, position, element)
    if (answer) return alignViewportOffset(scroller, answer.rect.top, position.offset)
  }
  const rect = target.getBoundingClientRect()
  // Anchor by `bottom` only when remounted or head-prepended into the same turn (not SSE tail append).
  const headPrepended =
    anchor.turnTailId !== undefined &&
    anchor.bottom !== undefined &&
    target.dataset.turnTailId === anchor.turnTailId &&
    (!wasConnected || (anchor.entryId !== undefined && target.dataset.entryId !== anchor.entryId))
  if (headPrepended && anchor.bottom !== undefined) alignViewportOffset(scroller, rect.bottom, anchor.bottom - anchor.viewportTop)
  else alignViewportOffset(scroller, rect.top, anchor.top - anchor.viewportTop)
}
