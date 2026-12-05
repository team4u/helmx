/**
 * Pure touch-scrolling inertia and `visualViewport` adaptation helpers for mobile terminals.
 * Kept in a `.ts` module to preserve strict React Fast Refresh on `.tsx` components.
 */

export interface TouchScrollOptions {
  container: HTMLElement
  getWheelTarget: () => EventTarget | null
  disabled?: () => boolean
}

/**
 * Converts single-finger vertical touch drags on a terminal container into synthetic WheelEvents
 * with momentum inertia scrolling, feeding xterm's normal scrollback and mouse-reporting apps.
 */
export function attachTouchInertiaScroll(options: TouchScrollOptions): () => void {
  const { container, getWheelTarget, disabled } = options
  let startY = 0
  let lastY = 0
  let lastX = 0
  let tracking = false
  let accumulator = 0
  let momentumRaf: number | null = null
  let samples: Array<{ dy: number; t: number }> = []

  const STEP_PX = 20
  const VELOCITY_WINDOW_MS = 100
  const MIN_FLICK_VELOCITY = 0.35
  const STOP_VELOCITY = 0.05
  const FRICTION = 0.92

  const stopMomentum = (): void => {
    if (momentumRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(momentumRaf)
      momentumRaf = null
    }
  }

  const emitWheel = (deltaY: number, clientX: number, clientY: number): void => {
    accumulator += deltaY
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
    samples = []
    if (disabled?.() || e.touches.length !== 1) {
      tracking = false
      return
    }
    const touch = e.touches[0]!
    tracking = true
    startY = touch.clientY
    lastY = touch.clientY
    lastX = touch.clientX
    accumulator = 0
  }

  const onTouchMove = (e: TouchEvent): void => {
    if (!tracking || disabled?.() || e.touches.length !== 1) return
    const touch = e.touches[0]!
    const dy = touch.clientY - lastY
    lastY = touch.clientY
    lastX = touch.clientX
    if (Math.abs(touch.clientY - startY) < 8 && Math.abs(accumulator) === 0) return
    if (e.cancelable) e.preventDefault()
    const now = performance.now()
    samples.push({ dy, t: now })
    const cutoff = now - VELOCITY_WINDOW_MS
    while (samples.length > 0 && samples[0]!.t < cutoff) samples.shift()
    emitWheel(dy, touch.clientX, touch.clientY)
  }

  const onTouchEnd = (): void => {
    if (!tracking) return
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
    container.removeEventListener('touchstart', onTouchStart)
    container.removeEventListener('touchmove', onTouchMove)
    container.removeEventListener('touchend', onTouchEnd)
    container.removeEventListener('touchcancel', onTouchEnd)
  }
}

/**
 * Observes `window.visualViewport` resize/scroll so mobile terminal stages shrink cleanly above
 * the OS virtual keyboard without pushing the topbar out of view.
 */
export function attachVisualViewportSync(
  target: HTMLElement,
  onResize?: () => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const vv = window.visualViewport
  let raf: number | null = null
  let lastHeight = 0

  const apply = (): void => {
    raf = null
    const height = Math.round(vv?.height ?? window.innerHeight)
    if (height > 0 && Math.abs(height - lastHeight) >= 2) {
      lastHeight = height
      target.style.setProperty('--term-vv-height', `${height}px`)
      onResize?.()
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
