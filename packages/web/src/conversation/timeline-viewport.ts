import { DISCLOSURE_SCROLLING_ATTR } from '@helmx/ui'
import { sameOutlineAnchor, type OutlineAnchor } from './outline-model.js'
import { resolveTimelineReadingTarget, type TimelineReadingPosition } from './timeline-reading-position.js'
import { alignViewportOffset, captureReflowAnchor, captureTimelineScrollAnchor, restoreReflowAnchor, restoreTimelineScrollAnchor, type TimelineScrollAnchor } from './timeline-scroll-anchor.js'
import {
  bottomIndicator, CAUGHT_UP, followsBottom, keepsReadingPosition, nextScrollMode,
  type ScrollEvent, type ScrollMode, type ScrollPosition,
} from './timeline-scroll-model.js'
import { calibrationStep, findEntryElement, findOutlineTarget, readingAnchor } from './timeline-viewport-dom.js'

interface ViewportEvents {
  bottom: (indicator: typeof CAUGHT_UP) => void
  width: (width: number) => void
  interrupt: () => void
  nearStart: () => void
}

/** A single conversation owns its scroll intent and a single frame for writes and measurements. */
export class TimelineViewport {
  private el!: HTMLElement
  private inner!: HTMLElement
  private events!: ViewportEvents
  private intent: ScrollMode = 'initial'
  private position: ScrollPosition = { top: 0, max: 0 }
  private lastScroll?: ScrollPosition
  private width = 0
  private reflow?: ReturnType<typeof captureReflowAnchor>
  private indicator = CAUGHT_UP
  private measure = false
  private frame?: number
  private write?: () => void
  private beforeCommit?: { anchor: TimelineScrollAnchor; prepend: boolean }
  private boundaryOffset?: number
  private locked?: OutlineAnchor
  private published?: OutlineAnchor
  private publish?: (anchor: OutlineAnchor | undefined) => void
  private ready = false
  private tailTrimmed = false

  get mode() { return this.intent }
  get following() { return followsBottom(this.intent) }

  connect(el: HTMLElement, inner: HTMLElement, events: ViewportEvents) {
    this.el = el
    this.inner = inner
    this.events = events
    el.toggleAttribute('data-following-bottom', this.following)
    if (this.ready && keepsReadingPosition(this.mode)) el.scrollTop = this.position.top
    events.bottom(this.indicator)
    const scroll = () => {
      const upward = el.scrollTop < (this.lastScroll ?? this.position).top
      this.sync(true)
      if (upward && this.mode === 'reading' && el.scrollTop < el.clientHeight / 3 && !el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) {
        events.nearStart()
      }
    }
    const interrupt = (event: Event) => {
      let upward = event.type === 'wheel' && (event as WheelEvent).deltaY < 0
      if (event.type === 'keydown') {
        if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]'))) return
        const { key, shiftKey } = event as KeyboardEvent
        if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(key)) return
        upward = ['ArrowUp', 'PageUp', 'Home'].includes(key) || (key === ' ' && shiftKey)
      }
      events.interrupt()
      this.transition(upward ? 'read' : 'input')
      if (upward && el.scrollTop <= 0 && el.clientHeight > 0 && !(event.target instanceof Element && event.target.closest('.msg-ai-process-body'))) events.nearStart()
    }
    const inputs = ['wheel', 'keydown', 'pointerdown', 'touchstart', 'touchmove']
    for (const type of inputs) el.addEventListener(type, interrupt, { passive: true })
    el.addEventListener('scroll', scroll, { passive: true })
    this.resize()
    let connected = true
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      if (!connected || (el.clientWidth === 0 && this.width > 0)) return
      this.resize()
      this.layout()
    })
    observer?.observe(inner)
    observer?.observe(el)
    return () => {
      connected = false
      observer?.disconnect()
      for (const type of inputs) el.removeEventListener(type, interrupt)
      el.removeEventListener('scroll', scroll)
      this.transition('disconnect')
      if (this.frame !== undefined) cancelAnimationFrame(this.frame)
      this.frame = undefined
      this.measure = false
      this.publish = undefined
    }
  }

  transition(event: ScrollEvent) {
    const next = nextScrollMode(this.mode, event)
    if (typeof event === 'object' && next === this.mode) return
    // A committed prepend must survive another reading gesture, but yield to a new destination.
    if (event === 'disconnect' || !keepsReadingPosition(this.mode) || !keepsReadingPosition(next)) {
      this.write = undefined
      this.beforeCommit = undefined
      this.boundaryOffset = undefined
    }
    if (event !== 'settled') this.locked = undefined
    if (!keepsReadingPosition(next)) this.reflow = undefined
    this.intent = next
    this.el.toggleAttribute('data-following-bottom', this.following)
  }

  private schedule(write?: () => void) {
    if (write) this.write = write
    else this.measure = true
    if (this.frame !== undefined) return
    const frame = requestAnimationFrame(() => {
      if (this.frame !== frame) return
      this.frame = undefined
      const pending = this.write
      this.write = undefined
      pending?.()
      if (!this.measure) return
      this.measure = false
      // A frame may see the new layout before ResizeObserver. Keep the pre-resize anchor.
      const { el, reflow } = this
      if (this.readingHistory && this.width > 0 && el.clientWidth === this.width &&
        (!reflow?.insideAnswer || reflow.scrollTop !== el.scrollTop || !el.contains(reflow.element))) {
        this.reflow = captureReflowAnchor(el)
      }
      this.publishOutline()
    })
    this.frame = frame
  }

  private get readingHistory() {
    return !this.following && this.position.max - this.position.top > 48
  }

  private sync(scrolled = false, added?: number) {
    const { el } = this
    if (scrolled && this.reflow && el.clientWidth !== this.width) return
    const position = { top: el.scrollTop, max: el.scrollHeight - el.clientHeight }
    if (scrolled && !el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) {
      this.transition({ type: 'scroll', previous: this.lastScroll ?? this.position, position, tailTrimmed: this.tailTrimmed })
    }
    // Layout can observe a new top before the browser dispatches the corresponding scroll event.
    if (scrolled || this.following || !this.lastScroll) this.lastScroll = position
    this.position = position
    const indicator = bottomIndicator(this.indicator, this.mode, position.max - position.top, added, !!this.locked)
    if (indicator !== this.indicator) {
      this.indicator = indicator
      this.events.bottom(indicator)
    }
    if (!this.readingHistory && el.clientWidth === this.width) this.reflow = undefined
    if (this.readingHistory || this.publish) this.schedule()
  }

  private resize() {
    const { el, reflow } = this
    const width = el.clientWidth
    if (width <= 0) return
    if (reflow?.insideAnswer) this.reflow = undefined
    if (reflow && !el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) restoreReflowAnchor(el, reflow, width !== this.width)
    if (width !== this.width) {
      this.width = width
      this.events.width(width)
    }
  }

  private calibrate(goal?: Parameters<typeof calibrationStep>[1]) {
    const step = calibrationStep(this.el, goal)
    const tick = () => {
      if (step()) this.schedule(tick)
      else this.transition('settled')
    }
    this.schedule(tick)
  }

  layout(added?: number) {
    const { el } = this
    if (this.following && el.scrollTop < el.scrollHeight - el.clientHeight) el.scrollTop = el.scrollHeight
    this.sync(false, added)
    if (this.mode === 'initial' && this.ready && !this.write) this.calibrate()
  }

  followLatest() {
    this.transition('follow')
    const { el } = this
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    this.sync()
  }

  captureBeforeCommit(prepend: boolean) {
    if (!this.ready || !keepsReadingPosition(this.mode) || this.write) return
    const anchor = captureTimelineScrollAnchor(this.el)
    if (anchor) this.beforeCommit = { anchor, prepend }
  }

  pinBoundary(boundary: HTMLElement) {
    this.transition('read')
    this.boundaryOffset = boundary.getBoundingClientRect().top - this.el.getBoundingClientRect().top
  }

  commit(input: { ready: boolean; tailTrimmed: boolean }, boundary: HTMLElement | null, added?: number) {
    this.ready = input.ready
    this.tailTrimmed = input.tailTrimmed
    const { el, beforeCommit, boundaryOffset } = this
    this.beforeCommit = undefined
    this.boundaryOffset = undefined
    if (boundary && boundaryOffset !== undefined) {
      alignViewportOffset(el, boundary.getBoundingClientRect().top, boundaryOffset, 0.5)
    } else if (beforeCommit) {
      // A partial turn can remount. Wait for its new tail to lay out.
      if (beforeCommit.prepend) this.schedule(() => { restoreTimelineScrollAnchor(el, beforeCommit.anchor); this.sync() })
      else restoreTimelineScrollAnchor(el, beforeCommit.anchor)
    }
    this.layout(added)
  }

  trackOutline(publish?: (anchor: OutlineAnchor | undefined) => void) {
    this.publish = publish
    this.publishOutline(true)
  }

  currentEntry() {
    return this.following ? undefined : (this.locked ?? readingAnchor(this.el, this.inner))?.entryId
  }

  private publishOutline(force = false) {
    if (!this.publish) return
    const anchor = this.locked ?? readingAnchor(this.el, this.inner)
    if (!force && sameOutlineAnchor(anchor, this.published)) return
    this.published = anchor
    this.publish(anchor)
  }

  row(id: string) { return findEntryElement(this.inner, id) }

  restore(position: TimelineReadingPosition) {
    const row = this.row(position.chunk ?? String(position.entryId))
    if (!row) return false
    this.transition('restore')
    const { el } = this
    const { element, rect, offset, answer } = resolveTimelineReadingTarget(row, position, el.clientHeight)
    alignViewportOffset(el, rect.top, offset)
    this.calibrate({ target: element, alignment: answer ?? offset })
    this.sync()
    return true
  }

  locate(row: HTMLElement, anchor?: OutlineAnchor) {
    const target = anchor ? findOutlineTarget(row, anchor) : row
    const deferred = !target || !!target.closest('[hidden]')
    if (target?.closest('.msg-ai-process-body[hidden]')) row.querySelector<HTMLButtonElement>('[data-process-toggle]')?.click()
    this.transition('locate')
    const reveal = (node: HTMLElement) => {
      const alignment = anchor ? 'start' : 'center'
      node.scrollIntoView({ behavior: 'smooth', block: alignment })
      this.calibrate({ target: node, alignment })
    }
    if (deferred && anchor) this.schedule(() => {
      if (this.inner.contains(row)) reveal(findOutlineTarget(row, anchor) ?? row)
      else this.transition('settled')
    })
    else reveal(target ?? row)
    if (anchor) {
      row.focus({ preventScroll: true })
      this.locked = anchor
      this.publishOutline(true)
    }
  }
}
