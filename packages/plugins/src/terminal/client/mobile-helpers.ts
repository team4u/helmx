/**
 * Pure mobile viewport pan & locked-height engine, `visualViewport` scroll reset & keyboard
 * detection, touch-scrolling inertia, 320ms long-press selection, and 2-finger pinch zoom helpers.
 * Plain `.ts` module (Fast Refresh safe; no runtime import of `keybindings.ts` to keep DAG acyclic).
 */
import { copyTextPreservingFocus } from './clipboard-links.ts'

export const MOBILE_HEIGHT_SETTLE_MS = 180
export const LONG_PRESS_MS = 320
export const MOVE_SLOP_PX = 8
export const TUI_MOUSE_WHEEL_STEP_PX = 20
export const MIN_FLICK_VELOCITY_PX_MS = 0.28
export const STOP_FLICK_VELOCITY_PX_MS = 0.04
export const FLICK_HOLD_STALE_MS = 50
export const NORMAL_FLICK_FRICTION = 0.968
export const TUI_FLICK_FRICTION = 0.95
export const CONSECUTIVE_FLICK_WINDOW_MS = 350
export const CONSECUTIVE_FLICK_CARRY_FACTOR = 0.75

const PAN_TRANSITION_CSS = 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1)'
const XTERM_MAC_PLATFORMS = new Set(['Macintosh', 'MacIntel', 'MacPPC', 'Mac68K'])
const NON_KEYBOARD_TERMINAL_DATA_PATTERN =
  /^(?:(?:\x1b\[<\d+;\d+;\d+[Mm])+|(?:\x1b\[\d+;\d+;\d+M)+|(?:\x1b\[M[\s\S]{3})+|\x1b\[[IO]|\x1b\[[?>=][\d;]*c|\x1b\[\??\d+;\d+\$y|\x1b\[\??\d+(?:;\d+)*[Rn]|\x1b\[\d+(?:;\d+)*t|\x1b\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP(?:[^\x1b]|\x1b(?!\\))*\x1b\\)+$/
const ALWAYS_RESET_INPUTS = new Set(['\r', '\n', '\x03', '\x04', '\x1b'])

let defaultLongPressMsOverride: number | null = null
export function setLongPressMsForTest(ms: number | undefined): void {
  defaultLongPressMsOverride = ms === undefined ? null : Math.max(1, Math.floor(ms))
}

export function preventFocusEvent(e: { cancelable?: boolean; preventDefault(): void }): void {
  if (e.cancelable !== false) e.preventDefault()
}

export const NO_FOCUS_EVENT_HANDLERS = {
  onPointerDown: preventFocusEvent,
  onMouseDown: preventFocusEvent,
  onTouchStart: preventFocusEvent,
} as const

const vibrateSafe = (ms: number): void => {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') { try { navigator.vibrate(ms) } catch { /* ignore */ } }
}

export interface KeyboardHeightTracker { width: number; maxHeight: number }
export type PanResetMode = 'always' | 'if-above-cursor'

export function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    try { if (window.matchMedia('(max-width: 860px)').matches || window.matchMedia('(pointer: coarse)').matches) return true } catch { /* ignore */ }
  }
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 860
}

export function isOsKeyboardVisible(width: number, height: number, innerHeight: number, tracker: KeyboardHeightTracker): boolean {
  const baseline = Math.max(height, innerHeight)
  if (tracker.width <= 0 || Math.abs(width - tracker.width) > 20) {
    tracker.width = width; tracker.maxHeight = baseline
  } else {
    tracker.maxHeight = Math.max(tracker.maxHeight, baseline)
  }
  return tracker.maxHeight - height > 150
}

export function findAttachedContentBottomRow(rows: number, cursorY: number, isRowNonEmpty: (viewportRow: number) => boolean): number | undefined {
  if (rows <= 0) return undefined
  const clampedY = Math.min(Math.max(0, cursorY), rows - 1)
  const scanLimit = Math.min(rows - 1, clampedY + 15)
  let lastNonEmpty = clampedY, blanks = 0
  for (let y = clampedY + 1; y <= scanLimit; y += 1) {
    if (isRowNonEmpty(y)) { lastNonEmpty = y; blanks = 0 }
    else if (++blanks > 1) break
  }
  if (clampedY + 15 <= rows - 1 && lastNonEmpty === scanLimit) return undefined
  return lastNonEmpty > clampedY ? lastNonEmpty : undefined
}

export interface CursorPanInput {
  lockedHeight: number
  visibleHeight: number
  rows: number
  cursorY: number
  cellHeight?: number
  paddingRows?: number
  contentBottomRow?: number
}

export function computeCursorPanOffset({ lockedHeight, visibleHeight, rows, cursorY, cellHeight, paddingRows = 1, contentBottomRow }: CursorPanInput): number {
  const maxOffset = Math.max(0, lockedHeight - visibleHeight)
  if (maxOffset <= 0 || rows <= 0 || visibleHeight <= 0) return 0
  const rowH = cellHeight && Number.isFinite(cellHeight) && cellHeight > 0 ? cellHeight : lockedHeight / rows
  const clampedY = Math.min(Math.max(0, cursorY), rows - 1), pad = Math.max(0, paddingRows)
  const offsetFor = (row: number): number => {
    const px = Math.min(lockedHeight, (row + 1 + pad) * rowH)
    return px <= visibleHeight ? 0 : Math.min(maxOffset, Math.max(0, Math.round(px - visibleHeight)))
  }
  const cursorOffset = offsetFor(clampedY)
  if (contentBottomRow !== undefined && Number.isFinite(contentBottomRow) && contentBottomRow > clampedY) {
    const clampedContent = Math.min(rows - 1, Math.floor(contentBottomRow))
    if (clampedContent > clampedY) {
      return Math.min(maxOffset, Math.max(cursorOffset, Math.min(offsetFor(clampedContent), Math.max(0, Math.floor((clampedY - 1) * rowH)))))
    }
  }
  return cursorOffset
}

export interface PanDeltaResult { nextOffsetY: number; remainingDeltaY: number; userPanned: boolean }

export function applyTouchPanDelta(currentOffsetY: number, maxOffset: number, deltaY: number, cursorTargetOffset: number, _wasUserPanned = false): PanDeltaResult {
  if (maxOffset <= 0) return { nextOffsetY: 0, remainingDeltaY: deltaY, userPanned: false }
  const cur = Math.min(maxOffset, Math.max(0, currentOffsetY)), target = Math.min(maxOffset, Math.max(0, cursorTargetOffset))
  const nextOffsetY = Math.min(maxOffset, Math.max(0, cur - deltaY)), remainingDeltaY = deltaY - (cur - nextOffsetY)
  return { nextOffsetY, remainingDeltaY, userPanned: remainingDeltaY > 0 || Math.abs(nextOffsetY - target) > 2 }
}

export const isNonKeyboardTerminalData = (data: string): boolean => Boolean(data && data.startsWith('\x1b') && NON_KEYBOARD_TERMINAL_DATA_PATTERN.test(data))
export const resolvePanResetModeForInput = (data: string): PanResetMode => (ALWAYS_RESET_INPUTS.has(data) ? 'always' : 'if-above-cursor')

export interface LockedStageSize { width: number; height: number }
export interface LockedStageUpdateInput { width: number; height: number; isKeyboardOpen: boolean; allowShrinkForLayoutChange: boolean }

export function resolveNextLockedStageSize(prev: LockedStageSize | null, { width, height, isKeyboardOpen, allowShrinkForLayoutChange }: LockedStageUpdateInput): LockedStageSize | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return prev
  if (!prev || Math.abs(width - prev.width) > 2) return { width, height }
  if (isKeyboardOpen) return prev
  return height > prev.height || (height < prev.height && allowShrinkForLayoutChange) ? { width: prev.width, height } : prev
}

export interface MobileStagePanBus {
  getVisibleHeight(): number
  setVisibleHeight(height: number): void
  subscribeVisibleHeight(listener: () => void): () => void
  resetToCursor(mode?: PanResetMode): void
  subscribeResetToCursor(listener: (mode: PanResetMode) => void): () => void
}

export function createMobileStagePanBus(): MobileStagePanBus {
  let visibleHeight = 0
  const heightListeners = new Set<() => void>(), resetListeners = new Set<(mode: PanResetMode) => void>()
  return {
    getVisibleHeight: () => visibleHeight,
    setVisibleHeight(h: number) {
      const norm = Number.isFinite(h) && h >= 0 ? h : 0
      if (visibleHeight === norm) return
      visibleHeight = norm
      for (const l of [...heightListeners]) l()
    },
    subscribeVisibleHeight(l) { heightListeners.add(l); return () => { heightListeners.delete(l) } },
    resetToCursor(mode = 'always') { for (const l of [...resetListeners]) l(mode) },
    subscribeResetToCursor(l) { resetListeners.add(l); return () => { resetListeners.delete(l) } },
  }
}

export type PinchZoomDirection = 'in' | 'out'
export interface TouchSelectionModifiers { shiftKey: boolean; altKey: boolean }

export const isMouseReportingActive = (container: HTMLElement): boolean =>
  container.classList.contains('enable-mouse-events') || container.querySelector('.xterm.enable-mouse-events') !== null

export function resolveTouchSelectionModifiers(container: HTMLElement, platform?: string): TouchSelectionModifiers {
  if (!isMouseReportingActive(container)) return { shiftKey: false, altKey: false }
  const p = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '')
  return XTERM_MAC_PLATFORMS.has(p) ? { shiftKey: false, altKey: true } : { shiftKey: true, altKey: false }
}

export interface XtermTouchSelectionTarget {
  hasSelection(): boolean
  getSelection(): string
  textarea?: HTMLTextAreaElement | null
  blur?: () => void
}

export interface TouchScrollOptions {
  container: HTMLElement
  getWheelTarget: () => EventTarget | null
  getTerm?: () => XtermTouchSelectionTarget | null
  disabled?: () => boolean
  onLongPress?: (point: { clientX: number; clientY: number }) => void
  onSelectionActiveChange?: (active: boolean) => void
  onSyntheticDispatch?: (run: () => void) => void
  onCopied?: (text: string) => void
  copyImpl?: (text: string) => Promise<boolean>
  onPinchZoom?: (direction: PinchZoomDirection) => void
  onPanStart?: () => void
  onPanEnd?: () => void
  onVerticalPanDelta?: (deltaY: number) => number
  panBus?: MobileStagePanBus
  longPressMs?: number
}

export function computeFlickVelocity(samples: readonly { y: number; t: number }[], now: number): number {
  if (samples.length < 2) return 0
  const last = samples[samples.length - 1]!, first = samples[0]!, dt = last.t - first.t
  if (now - last.t > FLICK_HOLD_STALE_MS || dt < 8) return 0
  const vWin = (last.y - first.y) / dt
  let vRel: number | null = null
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    const tailDt = last.t - samples[i]!.t
    if (tailDt >= 8) { vRel = (last.y - samples[i]!.y) / tailDt; break }
  }
  const raw = vRel !== null && Math.sign(vRel) === Math.sign(vWin) && Math.abs(vRel) > Math.abs(vWin) ? vRel : vWin
  return Math.abs(raw) < MIN_FLICK_VELOCITY_PX_MS ? 0 : raw
}

export function combineConsecutiveFlickVelocity(nextV: number, carryV: number, elapsedMs: number): number {
  return nextV !== 0 && carryV !== 0 && elapsedMs >= 0 && elapsedMs <= CONSECUTIVE_FLICK_WINDOW_MS && Math.sign(nextV) === Math.sign(carryV)
    ? nextV + carryV * CONSECUTIVE_FLICK_CARRY_FACTOR
    : nextV
}

const touchDist = (t1: Touch, t2: Touch): number => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY)

export function attachTouchInertiaScroll(options: TouchScrollOptions): () => void {
  const { container, getWheelTarget, getTerm, disabled, onLongPress, onSelectionActiveChange, onSyntheticDispatch, onCopied, onPinchZoom, onPanStart, onPanEnd, onVerticalPanDelta, panBus, longPressMs } = options
  const effectiveLongPressMs = longPressMs ?? defaultLongPressMsOverride ?? LONG_PRESS_MS
  const copyFn = options.copyImpl ?? copyTextPreservingFocus

  let startX = 0, startY = 0, lastX = 0, lastY = 0, lastTouchTime = 0
  let tracking = false, panStarted = false, isSelecting = false, wasSelecting = false, longPressFired = false
  let scrollDir: 'vertical' | 'horizontal' | null = null
  let selMods: TouchSelectionModifiers = { shiftKey: false, altKey: false }
  let pixelRem = 0, tuiAcc = 0, momentumRaf: number | null = null
  let curVel = 0, carryVel = 0, carryAt = 0, pinchLastDist: number | null = null
  let lpTimer: ReturnType<typeof setTimeout> | null = null
  let samples: Array<{ y: number; t: number }> = []
  let savedTa: { ta: HTMLTextAreaElement; readOnly: boolean; inputMode: string; imAttr: string | null; adAttr: string | null } | null = null

  const runSyn = (fn: () => void): void => (onSyntheticDispatch ? onSyntheticDispatch(fn) : fn())
  const clearCarry = (): void => { carryVel = 0; carryAt = 0 }
  const cancelLp = (): void => { if (lpTimer !== null) { clearTimeout(lpTimer); lpTimer = null } }
  const stopMomentum = (): void => {
    curVel = 0
    if (momentumRaf !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(momentumRaf); momentumRaf = null }
  }
  const endPan = (): void => { if (panStarted) { panStarted = false; onPanEnd?.() } }

  const dispatchMouse = (type: 'mousedown' | 'mousemove' | 'mouseup', pt: { clientX: number; clientY: number; screenX?: number; screenY?: number }, buttons: number, mods: TouchSelectionModifiers): void => {
    if (typeof MouseEvent === 'undefined') return
    const target = getWheelTarget() ?? container
    runSyn(() => target.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, view: typeof window !== 'undefined' ? window : undefined,
      ...(type !== 'mousemove' ? { detail: 1 } : {}),
      clientX: pt.clientX, clientY: pt.clientY,
      ...(pt.screenX !== undefined ? { screenX: pt.screenX } : {}),
      ...(pt.screenY !== undefined ? { screenY: pt.screenY } : {}),
      button: 0, buttons, shiftKey: mods.shiftKey, altKey: mods.altKey,
    })))
  }

  const restoreTa = (): void => {
    if (!savedTa) return
    const { ta, readOnly, inputMode, imAttr, adAttr } = savedTa
    savedTa = null
    ta.readOnly = readOnly; ta.inputMode = inputMode
    if (imAttr === null) ta.removeAttribute('inputmode'); else ta.setAttribute('inputmode', imAttr)
    if (adAttr === null) ta.removeAttribute('aria-disabled'); else ta.setAttribute('aria-disabled', adAttr)
  }

  const startTouchSelection = (pt: { clientX: number; clientY: number; screenX: number; screenY: number }): void => {
    isSelecting = wasSelecting = longPressFired = true; tracking = false; scrollDir = null; samples = []; pixelRem = tuiAcc = 0
    clearCarry(); endPan()
    selMods = resolveTouchSelectionModifiers(container)
    container.classList.add('term-touch-selecting')
    onSelectionActiveChange?.(true)
    if (!onSelectionActiveChange) {
      const term = getTerm?.(), ta = term?.textarea ?? null
      if (ta) {
        savedTa = { ta, readOnly: ta.readOnly, inputMode: ta.inputMode, imAttr: ta.getAttribute('inputmode'), adAttr: ta.getAttribute('aria-disabled') }
        ta.readOnly = true; ta.setAttribute('inputmode', 'none'); ta.inputMode = 'none'; ta.setAttribute('aria-disabled', 'true'); ta.blur(); term?.blur?.()
      }
    }
    vibrateSafe(40)
    dispatchMouse('mousedown', pt, 1, selMods)
  }

  const endTouchSelection = (clientX: number, clientY: number): void => {
    if (!isSelecting) return
    isSelecting = false
    const mods = selMods; selMods = { shiftKey: false, altKey: false }
    container.classList.remove('term-touch-selecting')
    dispatchMouse('mouseup', { clientX, clientY }, 0, mods)
    restoreTa()
    onSelectionActiveChange?.(false)
    const term = getTerm?.()
    if (term?.hasSelection()) {
      const sel = term.getSelection()
      if (sel) void copyFn(sel).then((ok) => { if (ok) onCopied?.(sel) })
    }
  }

  const emitWheel = (deltaY: number, clientX: number, clientY: number): void => {
    if (isSelecting || wasSelecting) return
    const rem = onVerticalPanDelta ? onVerticalPanDelta(deltaY) : deltaY
    const target = Math.abs(rem) >= 0.01 ? getWheelTarget() : null
    if (!target || typeof WheelEvent === 'undefined') return

    if (isMouseReportingActive(container)) {
      pixelRem = 0
      if (tuiAcc !== 0 && Math.sign(rem) !== Math.sign(tuiAcc)) tuiAcc = 0
      tuiAcc += rem
      const clicks = Math.trunc(tuiAcc / TUI_MOUSE_WHEEL_STEP_PX)
      if (!clicks) return
      tuiAcc -= clicks * TUI_MOUSE_WHEEL_STEP_PX
      const deltaMode = typeof WheelEvent.DOM_DELTA_LINE === 'number' ? WheelEvent.DOM_DELTA_LINE : 1
      runSyn(() => {
        for (let i = 0; i < Math.abs(clicks); i += 1) {
          target.dispatchEvent(new WheelEvent('wheel', { deltaY: clicks > 0 ? -1 : 1, deltaMode, bubbles: true, cancelable: true, clientX, clientY }))
        }
      })
      return
    }

    tuiAcc = 0
    if (pixelRem !== 0 && Math.sign(rem) !== Math.sign(pixelRem)) pixelRem = 0
    pixelRem += rem
    const wholePx = Math.trunc(pixelRem)
    if (!wholePx) return
    pixelRem -= wholePx
    const deltaMode = typeof WheelEvent.DOM_DELTA_PIXEL === 'number' ? WheelEvent.DOM_DELTA_PIXEL : 0
    runSyn(() => {
      const ev = new WheelEvent('wheel', { deltaY: -wholePx, deltaMode, bubbles: true, cancelable: true, clientX, clientY })
      Object.defineProperty(ev, 'wheelDeltaY', { value: wholePx * 2.4, configurable: true })
      target.dispatchEvent(ev)
    })
  }

  const onTouchStart = (e: TouchEvent): void => {
    if (Math.abs(curVel) > MIN_FLICK_VELOCITY_PX_MS) { carryVel = curVel; carryAt = performance.now() } else clearCarry()
    stopMomentum(); cancelLp(); endPan()
    if (isSelecting) endTouchSelection(lastX, lastY)
    samples = []; longPressFired = wasSelecting = false; scrollDir = null

    if (disabled?.()) { tracking = false; pinchLastDist = null; clearCarry(); return }
    if (e.touches.length === 2 && onPinchZoom) { tracking = false; pinchLastDist = touchDist(e.touches[0]!, e.touches[1]!); clearCarry(); return }
    pinchLastDist = null
    if (e.touches.length !== 1) { tracking = false; clearCarry(); return }

    const touch = e.touches[0]!
    tracking = true; startX = lastX = touch.clientX; startY = lastY = touch.clientY
    lastTouchTime = performance.now(); pixelRem = tuiAcc = 0

    if (getTerm) {
      const pt = { clientX: touch.clientX, clientY: touch.clientY, screenX: touch.screenX, screenY: touch.screenY }
      lpTimer = setTimeout(() => { lpTimer = null; startTouchSelection(pt) }, effectiveLongPressMs)
    } else if (onLongPress) {
      const pt = { clientX: touch.clientX, clientY: touch.clientY }
      lpTimer = setTimeout(() => {
        lpTimer = null; longPressFired = true; tracking = false; scrollDir = null; clearCarry(); endPan(); vibrateSafe(25); onLongPress(pt)
      }, effectiveLongPressMs)
    }
  }

  const onTouchMove = (e: TouchEvent): void => {
    if (disabled?.()) return
    if (e.touches.length === 2 && onPinchZoom) {
      cancelLp(); endPan(); scrollDir = null; clearCarry()
      if (isSelecting) endTouchSelection(lastX, lastY)
      if (e.cancelable) e.preventDefault()
      const dist = touchDist(e.touches[0]!, e.touches[1]!)
      if (pinchLastDist === null) { pinchLastDist = dist; return }
      const diff = dist - pinchLastDist
      if (Math.abs(diff) >= 24) { pinchLastDist = dist; onPinchZoom(diff > 0 ? 'in' : 'out') }
      return
    }
    if (e.touches.length !== 1) return
    const touch = e.touches[0]!
    if (isSelecting) {
      lastX = touch.clientX; lastY = touch.clientY
      if (e.cancelable) e.preventDefault()
      e.stopPropagation(); dispatchMouse('mousemove', touch, 1, selMods)
      return
    }
    if (!tracking || longPressFired || wasSelecting) return
    const dx = Math.abs(touch.clientX - startX), dyAbs = Math.abs(touch.clientY - startY)
    if (Math.hypot(dx, dyAbs) > MOVE_SLOP_PX) cancelLp()
    const prevY = lastY, dy = touch.clientY - lastY, now = performance.now()
    lastY = touch.clientY; lastX = touch.clientX

    if (scrollDir === null && (dx > 6 || dyAbs > 6)) {
      scrollDir = dyAbs >= dx ? 'vertical' : 'horizontal'
      if (scrollDir === 'vertical' && samples.length === 0) samples.push({ y: prevY, t: lastTouchTime })
    }
    if (scrollDir !== 'vertical') {
      if (scrollDir === 'horizontal') { cancelLp(); if (e.cancelable) e.preventDefault() }
      lastTouchTime = now; return
    }
    cancelLp()
    if (e.cancelable) e.preventDefault()
    e.stopPropagation()
    if (!panStarted) { panStarted = true; onPanStart?.() }
    samples.push({ y: touch.clientY, t: now })
    const cutoff = now - 100
    while (samples.length > 0 && samples[0]!.t < cutoff) samples.shift()
    emitWheel(dy, touch.clientX, touch.clientY)
  }

  const finishTouch = (e: TouchEvent, isCancel: boolean): void => {
    cancelLp(); endPan(); pinchLastDist = null
    const cVel = carryVel, cAt = carryAt; clearCarry()
    const prevDir = scrollDir; scrollDir = null
    if (isSelecting) {
      if (!isCancel && e.cancelable) e.preventDefault()
      const endTouch = e.changedTouches?.[0]
      endTouchSelection(endTouch?.clientX ?? lastX, endTouch?.clientY ?? lastY)
      tracking = longPressFired = wasSelecting = false; samples = []; return
    }
    if (isCancel || wasSelecting || !tracking || longPressFired || prevDir !== 'vertical') {
      tracking = longPressFired = wasSelecting = false; samples = []; return
    }
    tracking = false
    if (typeof requestAnimationFrame !== 'function') { samples = []; return }
    const endNow = performance.now()
    let vel = combineConsecutiveFlickVelocity(computeFlickVelocity(samples, endNow), cVel, endNow - cAt)
    samples = []
    if (!vel) return
    const friction = isMouseReportingActive(container) ? TUI_FLICK_FRICTION : NORMAL_FLICK_FRICTION
    curVel = vel
    let prevTime = endNow
    const step = (now: number): void => {
      if (isSelecting || wasSelecting) { curVel = 0; momentumRaf = null; return }
      const dt = Math.min(32, Math.max(1, now - prevTime)); prevTime = now
      emitWheel(vel * dt, lastX, lastY)
      vel *= Math.pow(friction, dt / 16)
      if (Math.abs(vel) > STOP_FLICK_VELOCITY_PX_MS) { curVel = vel; momentumRaf = requestAnimationFrame(step) }
      else { curVel = 0; momentumRaf = null }
    }
    momentumRaf = requestAnimationFrame(step)
  }

  const onTouchEnd = (e: TouchEvent): void => finishTouch(e, false)
  const onTouchCancel = (e: TouchEvent): void => finishTouch(e, true)
  container.addEventListener('touchstart', onTouchStart, { passive: true })
  container.addEventListener('touchmove', onTouchMove, { passive: false, capture: true })
  container.addEventListener('touchend', onTouchEnd, { passive: false })
  container.addEventListener('touchcancel', onTouchCancel, { passive: true })
  const unsubPanReset = panBus?.subscribeResetToCursor((mode) => { if (mode === 'always') { clearCarry(); stopMomentum() } })

  return () => {
    unsubPanReset?.(); clearCarry(); stopMomentum(); cancelLp(); endPan()
    if (isSelecting) {
      isSelecting = false; selMods = { shiftKey: false, altKey: false }
      container.classList.remove('term-touch-selecting'); restoreTa(); onSelectionActiveChange?.(false)
    }
    container.removeEventListener('touchstart', onTouchStart)
    container.removeEventListener('touchmove', onTouchMove, { capture: true })
    container.removeEventListener('touchend', onTouchEnd)
    container.removeEventListener('touchcancel', onTouchCancel)
  }
}

export interface MobilePanTermMetrics {
  rows: number; cursorY: number; cellHeight?: number; contentBottomRow?: number; isScrolledUpInNormalBuffer?: boolean
}
export interface MobileViewportPanOptions {
  getVisibleHeight?: () => number; getLockedHeight?: () => number; panBus?: MobileStagePanBus; getTermMetrics?: () => MobilePanTermMetrics | null
}
export interface MobileViewportPanController {
  setActive: (active: boolean) => void
  sync: (animate?: boolean) => void
  scheduleSync: () => void
  reset: (mode?: PanResetMode) => void
  onPanStart: () => void
  onPanEnd: () => void
  consumeVerticalDelta: (deltaY: number) => number
  getOffsetPx: () => number
  dispose: () => void
}

export function attachMobileViewportPan(viewportEl: HTMLElement, getCursorRowRatio: () => number, options?: MobileViewportPanOptions): MobileViewportPanController {
  let active = false, offsetPx = 0, userPanned = false, isDragging = false, disposed = false, rafId: number | null = null
  const panBus = options?.panBus
  const readLocked = (): number => options?.getLockedHeight ? options.getLockedHeight() : Math.max(viewportEl.offsetHeight, Math.round(viewportEl.getBoundingClientRect().height))
  const readVisible = (locked: number): number => {
    if (options?.getVisibleHeight) return options.getVisibleHeight()
    if (panBus) { const r = panBus.getVisibleHeight(); return r > 0 ? r : locked }
    if (typeof window === 'undefined') return locked
    return Math.max(0, Math.round((window.visualViewport ? window.visualViewport.height : window.innerHeight) - Math.max(0, viewportEl.getBoundingClientRect().top)))
  }
  const apply = (next: number, animate: boolean): void => {
    const c = Math.max(0, Math.round(next)); offsetPx = c
    viewportEl.style.transition = animate && !isDragging && c >= 0 ? PAN_TRANSITION_CSS : 'none'
    viewportEl.style.transform = c > 0 ? `translate3d(0, -${c}px, 0)` : ''
  }
  const computeTarget = (): { target: number; maxOffset: number } => {
    const lockedHeight = readLocked(), visibleHeight = readVisible(lockedHeight), maxOffset = Math.max(0, lockedHeight - visibleHeight)
    if (maxOffset <= 0 || lockedHeight <= 0 || visibleHeight <= 0) return { target: 0, maxOffset: 0 }
    const m = options?.getTermMetrics?.() ?? null
    if (m && m.rows > 0) {
      return { target: computeCursorPanOffset({ lockedHeight, visibleHeight, rows: m.rows, cursorY: m.cursorY, cellHeight: m.cellHeight, contentBottomRow: m.contentBottomRow }), maxOffset }
    }
    const bottomPx = Math.min(1, Math.max(0, Math.min(1, getCursorRowRatio())) + 0.08) * lockedHeight
    return { target: bottomPx <= visibleHeight ? 0 : Math.min(maxOffset, Math.round(bottomPx - visibleHeight)), maxOffset }
  }
  const sync = (animate = true): void => {
    if (disposed) return
    if (!active) { userPanned = false; apply(0, animate); return }
    const { target, maxOffset } = computeTarget()
    if (maxOffset <= 0) { userPanned = false; apply(0, animate); return }
    apply(userPanned ? Math.min(maxOffset, Math.max(0, offsetPx)) : target, animate)
  }
  const canAutoSync = (): boolean => !disposed && active && !userPanned && !isDragging && !options?.getTermMetrics?.()?.isScrolledUpInNormalBuffer
  const scheduleSync = (): void => {
    if (!canAutoSync()) return
    const locked = readLocked()
    if (locked - readVisible(locked) <= 0) return
    if (typeof requestAnimationFrame !== 'function') { sync(true); return }
    if (rafId !== null) return
    rafId = requestAnimationFrame(() => { rafId = null; if (canAutoSync()) sync(true) })
  }
  const reset = (mode: PanResetMode = 'always'): void => {
    if (disposed || !active || isDragging) return
    if (mode === 'if-above-cursor' && userPanned && offsetPx >= computeTarget().target - 2) return
    userPanned = false; sync(true)
  }

  const unsubHeight = panBus?.subscribeVisibleHeight(() => { if (!disposed && active && !isDragging) sync(true) })
  const unsubReset = panBus?.subscribeResetToCursor(reset)
  const vv = !panBus && typeof window !== 'undefined' ? window.visualViewport : null
  const onVv = (): void => { if (!disposed && active && !isDragging) sync(true) }
  vv?.addEventListener('resize', onVv); vv?.addEventListener('scroll', onVv)

  return {
    setActive(next) { if (disposed || active === next) return; active = next; userPanned = false; if (!active) apply(0, true); else sync(false) },
    sync, scheduleSync, reset,
    onPanStart() { isDragging = true; viewportEl.style.transition = 'none' },
    onPanEnd() { isDragging = false },
    consumeVerticalDelta(deltaY) {
      if (disposed || !active) return deltaY
      const { target, maxOffset } = computeTarget()
      if (maxOffset <= 0) return deltaY
      const res = applyTouchPanDelta(offsetPx, maxOffset, deltaY, target, userPanned)
      userPanned = res.userPanned
      if (res.nextOffsetY !== offsetPx) apply(res.nextOffsetY, false)
      return res.remainingDeltaY
    },
    getOffsetPx: () => offsetPx,
    dispose() {
      if (disposed) return
      disposed = true
      if (rafId !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = null }
      unsubHeight?.(); unsubReset?.(); vv?.removeEventListener('resize', onVv); vv?.removeEventListener('scroll', onVv)
      viewportEl.style.transform = ''; viewportEl.style.transition = ''
    },
  }
}

export interface VisualViewportSyncInfo { height: number; keyboardOpen: boolean; offsetTop: number }
export interface VisualViewportSyncOptions { onResize?: (info: VisualViewportSyncInfo) => void; onScrollReset?: () => void }

const sharedKeyboardTrackers = new WeakMap<object, KeyboardHeightTracker>()

export function attachVisualViewportSync(target: HTMLElement, onResizeOrOptions?: ((info: VisualViewportSyncInfo) => void) | VisualViewportSyncOptions): () => void {
  if (typeof window === 'undefined') return () => {}
  const opts: VisualViewportSyncOptions = typeof onResizeOrOptions === 'function' ? { onResize: onResizeOrOptions } : (onResizeOrOptions ?? {})
  const vv = window.visualViewport, key = vv ?? window
  let tracker = sharedKeyboardTrackers.get(key)
  if (!tracker) { tracker = { width: 0, maxHeight: 0 }; sharedKeyboardTrackers.set(key, tracker) }
  let raf: number | null = null, lastH = 0, lastOff = -1, lastKb: boolean | null = null

  const resetScroll = (): number => {
    if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0)
    const offsetTop = Math.max(0, Math.round(vv?.offsetTop ?? 0))
    if (lastOff === -1 || Math.abs(offsetTop - lastOff) >= 1) { lastOff = offsetTop; target.style.setProperty('--term-vv-offset-top', `${offsetTop}px`) }
    opts.onScrollReset?.()
    return offsetTop
  }
  const update = (): void => {
    raf = null
    const width = Math.round(vv?.width ?? window.innerWidth), height = Math.round(vv?.height ?? window.innerHeight)
    const isInit = lastH === 0, delta = Math.abs(height - lastH)
    if (height > 0 && (isInit || delta >= 2)) { lastH = height; target.style.setProperty('--term-vv-height', `${height}px`) }
    const keyboardOpen = isOsKeyboardVisible(width, height, Math.round(window.innerHeight), tracker)
    target.toggleAttribute('data-keyboard-visible', keyboardOpen)
    const offsetTop = resetScroll()
    if (isInit || delta >= 2 || lastKb !== keyboardOpen) { lastKb = keyboardOpen; opts.onResize?.({ height, keyboardOpen, offsetTop }) }
  }
  const schedule = (): void => { if (raf === null) { if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(update); else update() } }

  vv?.addEventListener('resize', schedule); vv?.addEventListener('scroll', resetScroll)
  window.addEventListener('resize', schedule); window.addEventListener('orientationchange', schedule)
  update()
  return () => {
    if (raf !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(raf); raf = null }
    vv?.removeEventListener('resize', schedule); vv?.removeEventListener('scroll', resetScroll)
    window.removeEventListener('resize', schedule); window.removeEventListener('orientationchange', schedule)
    target.style.removeProperty('--term-vv-height'); target.style.removeProperty('--term-vv-offset-top'); target.removeAttribute('data-keyboard-visible')
  }
}

export function decodeKeySequenceInput(raw: string): string {
  return raw
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\e/g, '\x1b').replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\t/g, '\t')
}

export interface AutoFocusTerminalGuardInput { active: boolean; isMobile: boolean; autoFocusOnActivate: boolean; blocked: boolean; container: HTMLElement | null }

export function shouldAutoFocusTerminalCanvas(input: AutoFocusTerminalGuardInput): boolean {
  if (!input.active || input.isMobile || !input.autoFocusOnActivate || input.blocked) return false
  if (typeof document === 'undefined' || document.visibilityState === 'hidden' || !input.container?.isConnected) return false
  if (typeof document.querySelectorAll === 'function') {
    for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
      if (dialog.contains(input.container)) continue
      let node: Element | null = dialog
      while (node && !node.hasAttribute('hidden') && getComputedStyle(node).display !== 'none') node = node.parentElement
      if (!node) return false
    }
  }
  const active = document.activeElement
  if (!active || input.container.contains(active)) return true
  const tag = active.tagName.toUpperCase(), role = active.getAttribute('role')
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (active as HTMLElement).isContentEditable) return false
  if (role === 'textbox' || role === 'combobox' || role === 'searchbox') return false
  return !(typeof active.closest === 'function' && active.closest('[role="menu"], [role="listbox"]'))
}

export function startMobileKeyRepeat(repeat: () => void, intervalMs: number): () => void {
  let interval: ReturnType<typeof setInterval> | undefined
  const delay = setTimeout(() => {
    interval = setInterval(repeat, intervalMs)
    repeat()
  }, 350)
  return () => { clearTimeout(delay); clearInterval(interval) }
}
