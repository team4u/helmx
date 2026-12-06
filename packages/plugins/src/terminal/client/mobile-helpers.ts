/**
 * Pure touch-scrolling inertia, 380ms long-press selection trigger, 2-finger pinch zoom,
 * `visualViewport` adaptation, and GPU `translate3d` mobile viewport pan helpers.
 * Kept in a `.ts` module to preserve strict React Fast Refresh on `.tsx` components.
 */

export type PinchZoomDirection = 'in' | 'out'

export interface TouchScrollOptions {
  container: HTMLElement
  getWheelTarget: () => EventTarget | null
  disabled?: () => boolean
  /** Triggered after a stationary 380ms single-finger long-press without cancelling scroll. */
  onLongPress?: (point: { clientX: number; clientY: number }) => void
  /** Triggered on 2-finger pinch gestures to smoothly adjust terminal font size. */
  onPinchZoom?: (direction: PinchZoomDirection) => void
  /** Optional viewport pan consumer called before wheel scroll; returns unconsumed deltaY. */
  onVerticalPanDelta?: (deltaY: number) => number
}

const LONG_PRESS_MS = 380
const MOVE_SLOP_PX = 8
const PINCH_STEP_PX = 24
const STEP_PX = 20
const VELOCITY_WINDOW_MS = 100
const MIN_FLICK_VELOCITY = 0.35
const STOP_VELOCITY = 0.05
const FRICTION = 0.92

function touchDistance(t1: Touch, t2: Touch): number {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY)
}

/**
 * Converts single-finger vertical touch drags on a terminal container into synthetic WheelEvents
 * with rAF momentum inertia scrolling, 380ms long-press selection trigger, and 2-finger pinch zoom.
 */
export function attachTouchInertiaScroll(options: TouchScrollOptions): () => void {
  const { container, getWheelTarget, disabled, onLongPress, onPinchZoom, onVerticalPanDelta } =
    options
  let startX = 0
  let startY = 0
  let lastY = 0
  let lastX = 0
  let tracking = false
  let longPressFired = false
  let accumulator = 0
  let momentumRaf: number | null = null
  let longPressTimer: ReturnType<typeof setTimeout> | null = null
  let pinchLastDist: number | null = null
  let samples: Array<{ dy: number; t: number }> = []

  const stopMomentum = (): void => {
    if (momentumRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(momentumRaf)
      momentumRaf = null
    }
  }

  const cancelLongPress = (): void => {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer)
      longPressTimer = null
    }
  }

  const emitWheel = (deltaY: number, clientX: number, clientY: number): void => {
    const remaining = onVerticalPanDelta ? onVerticalPanDelta(deltaY) : deltaY
    if (Math.abs(remaining) < 0.25) return
    accumulator += remaining
    const target = getWheelTarget()
    if (!target || typeof WheelEvent === 'undefined') return
    while (Math.abs(accumulator) >= STEP_PX) {
      const wheelDelta = accumulator > 0 ? -100 : 100
      target.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: wheelDelta,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
        }),
      )
      accumulator += accumulator > 0 ? -STEP_PX : STEP_PX
    }
  }

  const onTouchStart = (e: TouchEvent): void => {
    stopMomentum()
    cancelLongPress()
    samples = []
    longPressFired = false

    if (disabled?.()) {
      tracking = false
      pinchLastDist = null
      return
    }

    if (e.touches.length === 2 && onPinchZoom) {
      tracking = false
      pinchLastDist = touchDistance(e.touches[0]!, e.touches[1]!)
      return
    }

    pinchLastDist = null
    if (e.touches.length !== 1) {
      tracking = false
      return
    }
    const touch = e.touches[0]!
    tracking = true
    startX = touch.clientX
    startY = touch.clientY
    lastY = touch.clientY
    lastX = touch.clientX
    accumulator = 0

    if (onLongPress) {
      const pt = { clientX: touch.clientX, clientY: touch.clientY }
      longPressTimer = setTimeout(() => {
        longPressTimer = null
        longPressFired = true
        tracking = false
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          try {
            navigator.vibrate(25)
          } catch {
            /* ignore */
          }
        }
        onLongPress(pt)
      }, LONG_PRESS_MS)
    }
  }

  const onTouchMove = (e: TouchEvent): void => {
    if (disabled?.()) return

    if (e.touches.length === 2 && onPinchZoom) {
      cancelLongPress()
      if (e.cancelable) e.preventDefault()
      const dist = touchDistance(e.touches[0]!, e.touches[1]!)
      if (pinchLastDist === null) {
        pinchLastDist = dist
        return
      }
      const diff = dist - pinchLastDist
      if (Math.abs(diff) >= PINCH_STEP_PX) {
        pinchLastDist = dist
        onPinchZoom(diff > 0 ? 'in' : 'out')
      }
      return
    }

    if (!tracking || longPressFired || e.touches.length !== 1) return
    const touch = e.touches[0]!
    const movedX = Math.abs(touch.clientX - startX)
    const movedY = Math.abs(touch.clientY - startY)
    if (movedX > MOVE_SLOP_PX || movedY > MOVE_SLOP_PX) {
      cancelLongPress()
    }
    const dy = touch.clientY - lastY
    lastY = touch.clientY
    lastX = touch.clientX
    if (movedY < MOVE_SLOP_PX && Math.abs(accumulator) === 0) return
    if (e.cancelable) e.preventDefault()
    const now = performance.now()
    samples.push({ dy, t: now })
    const cutoff = now - VELOCITY_WINDOW_MS
    while (samples.length > 0 && samples[0]!.t < cutoff) samples.shift()
    emitWheel(dy, touch.clientX, touch.clientY)
  }

  const onTouchEnd = (): void => {
    cancelLongPress()
    pinchLastDist = null
    if (!tracking || longPressFired) {
      tracking = false
      longPressFired = false
      return
    }
    tracking = false
    if (samples.length < 2 || typeof requestAnimationFrame !== 'function') return
    const first = samples[0]!
    const last = samples[samples.length - 1]!
    const dt = last.t - first.t
    if (dt <= 0) return
    let totalDy = 0
    for (const s of samples) totalDy += s.dy
    let velocity = totalDy / dt // px/ms
    if (Math.abs(velocity) < MIN_FLICK_VELOCITY) return

    let prevTime = performance.now()
    const step = (now: number): void => {
      const elapsed = Math.min(32, Math.max(1, now - prevTime))
      prevTime = now
      emitWheel(velocity * elapsed, lastX, lastY)
      velocity *= Math.pow(FRICTION, elapsed / 16)
      if (Math.abs(velocity) > STOP_VELOCITY) {
        momentumRaf = requestAnimationFrame(step)
      } else {
        momentumRaf = null
      }
    }
    momentumRaf = requestAnimationFrame(step)
  }

  container.addEventListener('touchstart', onTouchStart, { passive: true })
  container.addEventListener('touchmove', onTouchMove, { passive: false })
  container.addEventListener('touchend', onTouchEnd, { passive: true })
  container.addEventListener('touchcancel', onTouchEnd, { passive: true })

  return () => {
    stopMomentum()
    cancelLongPress()
    container.removeEventListener('touchstart', onTouchStart)
    container.removeEventListener('touchmove', onTouchMove)
    container.removeEventListener('touchend', onTouchEnd)
    container.removeEventListener('touchcancel', onTouchEnd)
  }
}

// ---------------------------------------------------------------------------
// GPU `translate3d` Mobile Viewport Pan (keeps cursor visible above keyboard)
// ---------------------------------------------------------------------------

export interface MobileViewportPanOptions {
  /** Override visible height reader (defaults to `window.visualViewport.height`). */
  getVisibleHeight?: () => number
  /** Override locked canvas height reader (defaults to `viewportEl.offsetHeight`). */
  getLockedHeight?: () => number
}

export interface MobileViewportPanController {
  setActive: (active: boolean) => void
  sync: (animate?: boolean) => void
  reset: () => void
  consumeVerticalDelta: (deltaY: number) => number
  getOffsetPx: () => number
  dispose: () => void
}

const PAN_TRANSITION_CSS = 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1)'

/**
 * Smoothly shifts the terminal canvas via GPU `transform: translate3d(0, -offsetPx, 0)` while
 * a mobile soft keyboard or bottom panel is open (`fitFrozen`), keeping the active cursor line
 * visible without resizing remote `tmux` rows.
 */
export function attachMobileViewportPan(
  viewportEl: HTMLElement,
  getCursorRowRatio: () => number,
  options?: MobileViewportPanOptions,
): MobileViewportPanController {
  let active = false
  let offsetPx = 0
  let userPanned = false
  let disposed = false
  let rafId: number | null = null

  const readLockedHeight = (): number => {
    if (options?.getLockedHeight) return options.getLockedHeight()
    const rect = viewportEl.getBoundingClientRect()
    return Math.max(viewportEl.offsetHeight, Math.round(rect.height))
  }

  const readVisibleHeight = (): number => {
    if (options?.getVisibleHeight) return options.getVisibleHeight()
    if (typeof window === 'undefined') return readLockedHeight()
    const vv = window.visualViewport
    const top = viewportEl.getBoundingClientRect().top
    const viewportBottom = vv ? vv.height : window.innerHeight
    return Math.max(0, Math.round(viewportBottom - Math.max(0, top)))
  }

  const applyTransform = (nextOffset: number, animate: boolean): void => {
    const clamped = Math.max(0, Math.round(nextOffset))
    offsetPx = clamped
    viewportEl.style.transition = animate ? PAN_TRANSITION_CSS : 'none'
    viewportEl.style.transform = clamped > 0 ? `translate3d(0, -${clamped}px, 0)` : ''
  }

  const computeTargetOffset = (): { target: number; maxOffset: number } => {
    const lockedHeight = readLockedHeight()
    const visibleHeight = readVisibleHeight()
    const maxOffset = Math.max(0, lockedHeight - visibleHeight)
    if (maxOffset <= 0 || lockedHeight <= 0 || visibleHeight <= 0) {
      return { target: 0, maxOffset: 0 }
    }
    const ratio = Math.max(0, Math.min(1, getCursorRowRatio()))
    const paddedRatio = Math.min(1, ratio + 0.08)
    const cursorBottomPx = paddedRatio * lockedHeight
    const target =
      cursorBottomPx <= visibleHeight
        ? 0
        : Math.min(maxOffset, Math.round(cursorBottomPx - visibleHeight))
    return { target, maxOffset }
  }

  const sync = (animate = true): void => {
    if (disposed) return
    if (!active) {
      userPanned = false
      applyTransform(0, animate)
      return
    }
    const { target, maxOffset } = computeTargetOffset()
    if (maxOffset <= 0) {
      userPanned = false
      applyTransform(0, animate)
      return
    }
    if (userPanned) {
      applyTransform(Math.min(maxOffset, offsetPx), animate)
      return
    }
    applyTransform(target, animate)
  }

  const scheduleSync = (): void => {
    if (disposed || !active) return
    if (typeof requestAnimationFrame !== 'function') {
      sync(true)
      return
    }
    if (rafId !== null) return
    rafId = requestAnimationFrame(() => {
      rafId = null
      sync(true)
    })
  }

  const vv = typeof window !== 'undefined' ? window.visualViewport : null
  if (vv) {
    vv.addEventListener('resize', scheduleSync)
    vv.addEventListener('scroll', scheduleSync)
  }

  return {
    setActive(nextActive: boolean): void {
      if (disposed || active === nextActive) return
      active = nextActive
      if (!active) {
        userPanned = false
        applyTransform(0, true)
      } else {
        userPanned = false
        sync(true)
      }
    },
    sync,
    reset(): void {
      if (disposed) return
      userPanned = false
      sync(true)
    },
    consumeVerticalDelta(deltaY: number): number {
      if (disposed || !active) return deltaY
      const { target, maxOffset } = computeTargetOffset()
      if (maxOffset <= 0) return deltaY
      const next = Math.min(maxOffset, Math.max(0, offsetPx - deltaY))
      const consumed = offsetPx - next
      const remaining = deltaY - consumed
      if (next !== offsetPx) {
        userPanned = Math.abs(next - target) > 2
        applyTransform(next, false)
      }
      return remaining
    },
    getOffsetPx(): number {
      return offsetPx
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      if (vv) {
        vv.removeEventListener('resize', scheduleSync)
        vv.removeEventListener('scroll', scheduleSync)
      }
      viewportEl.style.transform = ''
      viewportEl.style.transition = ''
    },
  }
}

/**
 * Observes `window.visualViewport` resize/scroll so mobile terminal stages track
 * OS virtual keyboard visibility cleanly without pushing the topbar out of view.
 */
export function attachVisualViewportSync(
  target: HTMLElement,
  onResize?: (info: { height: number; keyboardOpen: boolean }) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const vv = window.visualViewport
  let raf: number | null = null
  let lastHeight = 0
  let baselineWidth = 0
  let baselineMaxHeight = 0
  const KEYBOARD_SHRINK_THRESHOLD_PX = 150

  const apply = (): void => {
    raf = null
    const width = Math.round(vv?.width ?? window.innerWidth)
    const height = Math.round(vv?.height ?? window.innerHeight)
    const fullHeight = Math.max(height, Math.round(window.innerHeight))
    if (baselineWidth === 0 || Math.abs(width - baselineWidth) > 24) {
      baselineWidth = width
      baselineMaxHeight = fullHeight
    } else {
      baselineMaxHeight = Math.max(baselineMaxHeight, fullHeight)
    }
    const keyboardOpen = baselineMaxHeight - height > KEYBOARD_SHRINK_THRESHOLD_PX

    if (height > 0 && Math.abs(height - lastHeight) >= 2) {
      lastHeight = height
      target.style.setProperty('--term-vv-height', `${height}px`)
      onResize?.({ height, keyboardOpen })
    }
  }

  const schedule = (): void => {
    if (raf !== null) return
    if (typeof requestAnimationFrame === 'function') {
      raf = requestAnimationFrame(apply)
    } else {
      apply()
    }
  }

  if (vv) {
    vv.addEventListener('resize', schedule)
    vv.addEventListener('scroll', schedule)
  } else {
    window.addEventListener('resize', schedule)
  }
  window.addEventListener('orientationchange', schedule)
  schedule()

  return () => {
    if (raf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(raf)
    }
    if (vv) {
      vv.removeEventListener('resize', schedule)
      vv.removeEventListener('scroll', schedule)
    } else {
      window.removeEventListener('resize', schedule)
    }
    window.removeEventListener('orientationchange', schedule)
    target.style.removeProperty('--term-vv-height')
  }
}

/**
 * Applies a latched Ctrl modifier to a single ASCII character when possible.
 * Returns the control byte (e.g. 'c' -> '\x03') or the original character if unmappable.
 */
export function applyCtrlModifier(input: string): string {
  if (input.length !== 1) return input
  const code = input.toUpperCase().charCodeAt(0)
  if (code >= 64 && code <= 95) {
    return String.fromCharCode(code - 64)
  }
  if (input === '?') return '\x7f'
  return input
}

/**
 * Unescapes common terminal escape sequences entered by users in custom quick-key editor
 * (e.g. `\\x1b`, `\\r`, `\\n`, `\\t`).
 */
export function decodeKeySequenceInput(raw: string): string {
  return raw
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\e/g, '\x1b')
    .replace(/\\r/g, '\r')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
}

export function encodeKeySequenceForEdit(seq: string): string {
  let out = ''
  for (let i = 0; i < seq.length; i += 1) {
    const code = seq.charCodeAt(i)
    if (code === 0x1b) out += '\\e'
    else if (code === 0x0d) out += '\\r'
    else if (code === 0x0a) out += '\\n'
    else if (code === 0x09) out += '\\t'
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += seq.charAt(i)
  }
  return out
}
