/**
 * Pure mobile viewport pan & locked-height engine (ported from `tern`),
 * `visualViewport` scroll reset & keyboard detection, touch-scrolling inertia,
 * 320ms long-press selection trigger, and 2-finger pinch zoom helpers.
 * Kept in a `.ts` module to preserve strict React Fast Refresh on `.tsx` components.
 */

import { copyTextPreservingFocus } from './clipboard-links.ts'

export const MOBILE_HEIGHT_SETTLE_MS = 180

const OS_KEYBOARD_THRESHOLD_PX = 150
const ORIENTATION_WIDTH_DELTA_PX = 20
const LOCKED_WIDTH_DELTA_PX = 2
const CURSOR_SNAP_TOLERANCE_PX = 2
const MAX_BELOW_CURSOR_LOOKAHEAD_ROWS = 14
const MAX_CONSECUTIVE_BLANK_ROWS = 1
const PAN_TRANSITION_CSS = 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1)'

export interface KeyboardHeightTracker {
  width: number
  maxHeight: number
}

export type PanResetMode = 'always' | 'if-above-cursor'

/**
 * Detects whether the current viewport is mobile-sized (`<= 860px`) or coarse-pointer touch.
 */
export function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    try {
      if (
        window.matchMedia('(max-width: 860px)').matches ||
        window.matchMedia('(pointer: coarse)').matches
      ) {
        return true
      }
    } catch {
      /* ignore matchMedia errors in headless environments */
    }
  }
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 860
}

/**
 * Detects whether the mobile OS soft keyboard is open by tracking the same-width
 * maximum baseline height (compatible with both iOS Safari and Android WebView)
 * while ignoring browser address-bar height deltas smaller than `150px`.
 */
export function isOsKeyboardVisible(
  width: number,
  height: number,
  innerHeight: number,
  tracker: KeyboardHeightTracker,
): boolean {
  const baselineHeight = Math.max(height, innerHeight)
  if (
    tracker.width <= 0 ||
    Math.abs(width - tracker.width) > ORIENTATION_WIDTH_DELTA_PX
  ) {
    tracker.width = width
    tracker.maxHeight = baselineHeight
  } else {
    tracker.maxHeight = Math.max(tracker.maxHeight, baselineHeight)
  }
  return tracker.maxHeight - height > OS_KEYBOARD_THRESHOLD_PX
}

/**
 * Probes bounded non-empty content attached immediately below the cursor (such as a TUI
 * autocomplete dropdown or status hint): scans up to 14 rows below the cursor allowing
 * at most 1 consecutive blank separator row. If content runs continuously past the
 * lookahead cap (typical of full-screen editors like `vim`/`less`/`htop`), returns
 * `undefined` so full-screen buffers are never pushed off the top.
 */
export function findAttachedContentBottomRow(
  rows: number,
  cursorY: number,
  isRowNonEmpty: (viewportRow: number) => boolean,
): number | undefined {
  if (rows <= 0) {
    return undefined
  }
  const clampedCursorY = Math.min(Math.max(0, cursorY), rows - 1)
  const scanLimit = Math.min(
    rows - 1,
    clampedCursorY + MAX_BELOW_CURSOR_LOOKAHEAD_ROWS + 1,
  )
  let lastNonEmptyRow = clampedCursorY
  let consecutiveBlanks = 0

  for (let y = clampedCursorY + 1; y <= scanLimit; y += 1) {
    if (isRowNonEmpty(y)) {
      lastNonEmptyRow = y
      consecutiveBlanks = 0
    } else {
      consecutiveBlanks += 1
      if (consecutiveBlanks > MAX_CONSECUTIVE_BLANK_ROWS) {
        break
      }
    }
  }

  if (
    clampedCursorY + MAX_BELOW_CURSOR_LOOKAHEAD_ROWS + 1 <= rows - 1 &&
    lastNonEmptyRow === scanLimit
  ) {
    return undefined
  }

  return lastNonEmptyRow > clampedCursorY ? lastNonEmptyRow : undefined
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

/**
 * Computes the upward vertical pixel translation required to keep both the cursor line
 * and any attached TUI dropdown below it inside the visible viewport above the keyboard,
 * clamped so the cursor itself never scrolls above the top visible boundary.
 */
export function computeCursorPanOffset({
  lockedHeight,
  visibleHeight,
  rows,
  cursorY,
  cellHeight,
  paddingRows = 1,
  contentBottomRow,
}: CursorPanInput): number {
  const maxOffset = Math.max(0, lockedHeight - visibleHeight)
  if (maxOffset <= 0 || rows <= 0 || visibleHeight <= 0) {
    return 0
  }
  const rowHeight =
    cellHeight && Number.isFinite(cellHeight) && cellHeight > 0
      ? cellHeight
      : lockedHeight / rows
  const clampedCursorY = Math.min(Math.max(0, cursorY), rows - 1)
  const effectivePadding = Math.max(0, paddingRows)
  const cursorBottomPx = Math.min(
    lockedHeight,
    (clampedCursorY + 1 + effectivePadding) * rowHeight,
  )
  const cursorOffset =
    cursorBottomPx <= visibleHeight
      ? 0
      : Math.min(maxOffset, Math.max(0, Math.round(cursorBottomPx - visibleHeight)))

  if (
    contentBottomRow !== undefined &&
    Number.isFinite(contentBottomRow) &&
    contentBottomRow > clampedCursorY
  ) {
    const clampedContentRow = Math.min(rows - 1, Math.floor(contentBottomRow))
    if (clampedContentRow > clampedCursorY) {
      const contentBottomPx = Math.min(
        lockedHeight,
        (clampedContentRow + 1 + effectivePadding) * rowHeight,
      )
      const contentOffset =
        contentBottomPx <= visibleHeight
          ? 0
          : Math.min(maxOffset, Math.max(0, Math.round(contentBottomPx - visibleHeight)))
      const maxCursorVisibleOffset = Math.max(
        0,
        Math.floor((clampedCursorY - 1) * rowHeight),
      )
      return Math.min(
        maxOffset,
        Math.max(cursorOffset, Math.min(contentOffset, maxCursorVisibleOffset)),
      )
    }
  }

  return cursorOffset
}

export interface PanDeltaResult {
  nextOffsetY: number
  remainingDeltaY: number
  userPanned: boolean
}

/**
 * Two-stage vertical touch gesture consumer:
 * consumes finger drag to pan within the locked full-screen canvas first, forwarding
 * only overflow delta to scrollback wheel events. Restores automatic cursor tracking
 * only when resting within `2px` of the cursor target so manually inspecting the top
 * of the screen or a dropdown never snaps back unexpectedly.
 */
export function applyTouchPanDelta(
  currentOffsetY: number,
  maxOffset: number,
  deltaY: number,
  cursorTargetOffset: number,
  _wasUserPanned = false,
): PanDeltaResult {
  if (maxOffset <= 0) {
    return {
      nextOffsetY: 0,
      remainingDeltaY: deltaY,
      userPanned: false,
    }
  }
  const clampedCurrent = Math.min(maxOffset, Math.max(0, currentOffsetY))
  const clampedTarget = Math.min(maxOffset, Math.max(0, cursorTargetOffset))
  const rawNext = clampedCurrent - deltaY
  const nextOffsetY = Math.min(maxOffset, Math.max(0, rawNext))
  const consumed = clampedCurrent - nextOffsetY
  const remainingDeltaY = deltaY - consumed
  const userPanned =
    remainingDeltaY > 0 ||
    Math.abs(nextOffsetY - clampedTarget) > CURSOR_SNAP_TOLERANCE_PX

  return {
    nextOffsetY,
    remainingDeltaY,
    userPanned,
  }
}

const NON_KEYBOARD_TERMINAL_DATA_PATTERN =
  /^(?:(?:\x1b\[<\d+;\d+;\d+[Mm])+|(?:\x1b\[\d+;\d+;\d+M)+|(?:\x1b\[M[\s\S]{3})+|\x1b\[[IO]|\x1b\[[?>=][\d;]*c|\x1b\[\??\d+;\d+\$y|\x1b\[\??\d+(?:;\d+)*[Rn]|\x1b\[\d+(?:;\d+)*t|\x1b\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP(?:[^\x1b]|\x1b(?!\\))*\x1b\\)+$/

/**
 * Identifies synthetic non-keyboard protocol payloads emitted via xterm `onData`
 * (mouse reports, focus reports, DA/DECRPM/CPR/OSC/DCS replies) so they never
 * reset manual pan position or consume modifiers.
 */
export function isNonKeyboardTerminalData(data: string): boolean {
  if (!data || !data.startsWith('\x1b')) {
    return false
  }
  return NON_KEYBOARD_TERMINAL_DATA_PATTERN.test(data)
}

/**
 * Selects the pan reset strategy for user keyboard input:
 * commit/cancel keys (`\r`, `\n`, Ctrl+C/D, Esc) always reset back to cursor tracking;
 * navigation and filter typing only reset if the user had panned above the cursor,
 * preventing a manually revealed TUI dropdown from jumping away while filtering.
 */
export function resolvePanResetModeForInput(data: string): PanResetMode {
  if (
    data === '\r' ||
    data === '\n' ||
    data === '\x03' ||
    data === '\x04' ||
    data === '\x1b'
  ) {
    return 'always'
  }
  return 'if-above-cursor'
}

export interface LockedStageSize {
  width: number
  height: number
}

export interface LockedStageUpdateInput {
  width: number
  height: number
  isKeyboardOpen: boolean
  allowShrinkForLayoutChange: boolean
}

/**
 * Resolves the mobile locked full-screen terminal stage dimensions:
 * NEVER shrinks locked height while OS keyboard or bottom panels are open;
 * only re-anchors on orientation/width change, taller unlocked viewport space,
 * or an explicit layout change shrink grant.
 */
export function resolveNextLockedStageSize(
  prev: LockedStageSize | null,
  input: LockedStageUpdateInput,
): LockedStageSize | null {
  const { width, height, isKeyboardOpen, allowShrinkForLayoutChange } = input
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return prev
  }
  if (!prev) {
    return { width, height }
  }
  if (Math.abs(width - prev.width) > LOCKED_WIDTH_DELTA_PX) {
    return { width, height }
  }
  if (isKeyboardOpen) {
    return prev
  }
  if (height > prev.height) {
    return { width: prev.width, height }
  }
  if (height < prev.height && allowShrinkForLayoutChange) {
    return { width: prev.width, height }
  }
  return prev
}

export interface MobileStagePanBus {
  getVisibleHeight(): number
  setVisibleHeight(height: number): void
  subscribeVisibleHeight(listener: () => void): () => void
  resetToCursor(mode?: PanResetMode): void
  subscribeResetToCursor(listener: (mode: PanResetMode) => void): () => void
}

/**
 * Imperative event bus for high-frequency mobile visible-height updates and cursor
 * pan resets, avoiding React tree re-renders during keyboard animations and typing.
 */
export function createMobileStagePanBus(): MobileStagePanBus {
  let visibleHeight = 0
  const heightListeners = new Set<() => void>()
  const resetListeners = new Set<(mode: PanResetMode) => void>()

  return {
    getVisibleHeight() {
      return visibleHeight
    },
    setVisibleHeight(height: number) {
      const normalized = Number.isFinite(height) && height >= 0 ? height : 0
      if (visibleHeight === normalized) return
      visibleHeight = normalized
      for (const listener of [...heightListeners]) {
        listener()
      }
    },
    subscribeVisibleHeight(listener: () => void) {
      heightListeners.add(listener)
      return () => {
        heightListeners.delete(listener)
      }
    },
    resetToCursor(mode: PanResetMode = 'always') {
      for (const listener of [...resetListeners]) {
        listener(mode)
      }
    },
    subscribeResetToCursor(listener: (mode: PanResetMode) => void) {
      resetListeners.add(listener)
      return () => {
        resetListeners.delete(listener)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Touch Inertia Scrolling, 320ms Long-Press Selection & 2-Finger Pinch Zoom
// ---------------------------------------------------------------------------

export type PinchZoomDirection = 'in' | 'out'

export interface TouchSelectionModifiers {
  shiftKey: boolean
  altKey: boolean
}

const XTERM_MAC_PLATFORMS = new Set(['Macintosh', 'MacIntel', 'MacPPC', 'Mac68K'])

/**
 * Returns true when xterm.js has active mouse-reporting mode enabled on the terminal root
 * (e.g. interactive TUIs like `agy`, `claude`, `vim`, `htop`).
 */
export function isMouseReportingActive(container: HTMLElement): boolean {
  return (
    container.classList.contains('enable-mouse-events') ||
    container.querySelector('.xterm.enable-mouse-events') !== null
  )
}

/**
 * Resolves the exact `@xterm/xterm` force-selection modifier for long-press touch drag:
 * - Normal shell (no `.enable-mouse-events`): `{ shiftKey: false, altKey: false }`
 *   (avoids xterm's `_handleIncrementalClick` when `shiftKey` is set outside mouse-reporting mode).
 * - Mouse-reporting TUI (`.xterm.enable-mouse-events`): matches xterm's exact platform predicate
 *   (`macOptionClickForcesSelection: true` -> `altKey` on Mac platforms, `shiftKey` elsewhere).
 */
export function resolveTouchSelectionModifiers(
  container: HTMLElement,
  platform?: string,
): TouchSelectionModifiers {
  if (!isMouseReportingActive(container)) {
    return { shiftKey: false, altKey: false }
  }
  const p = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '')
  const isXtermMac = XTERM_MAC_PLATFORMS.has(p)
  return isXtermMac ? { shiftKey: false, altKey: true } : { shiftKey: true, altKey: false }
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
  /** Optional xterm handle for 320ms long-press in-place drag selection + auto-copy. */
  getTerm?: () => XtermTouchSelectionTarget | null
  disabled?: () => boolean
  /** Triggered after a stationary 320ms single-finger long-press when `getTerm` is not supplied. */
  onLongPress?: (point: { clientX: number; clientY: number }) => void
  /** Called synchronously before synthetic `mousedown` (true) and after `mouseup` / dispose (false). */
  onSelectionActiveChange?: (active: boolean) => void
  /** Wraps synthetic wheel/mouse dispatches so callers can ignore synthetic xterm `onData`. */
  onSyntheticDispatch?: (run: () => void) => void
  /** Called after long-press drag selection successfully copies text to clipboard. */
  onCopied?: (text: string) => void
  /** Injectable clipboard writer for deterministic tests (defaults to `copyTextPreservingFocus`). */
  copyImpl?: (text: string) => Promise<boolean>
  /** Triggered on 2-finger pinch gestures to smoothly adjust terminal font size. */
  onPinchZoom?: (direction: PinchZoomDirection) => void
  /** Called when a single-finger vertical pan drag starts/ends so CSS transitions can pause. */
  onPanStart?: () => void
  onPanEnd?: () => void
  /** Optional viewport pan consumer called before wheel scroll; returns unconsumed deltaY. */
  onVerticalPanDelta?: (deltaY: number) => number
  /** Optional mobile pan bus so explicit reset-to-cursor actions (e.g. Scroll to bottom) halt in-flight flick momentum. */
  panBus?: MobileStagePanBus
  /** Optional long-press delay override in milliseconds (defaults to `LONG_PRESS_MS = 320`). */
  longPressMs?: number
}

export type TouchInertiaScrollOptions = TouchScrollOptions

export const LONG_PRESS_MS = 320
let defaultLongPressMsOverride: number | null = null

/** Test-only override for the default long-press delay (pass `undefined` to restore `LONG_PRESS_MS = 320`). */
export function setLongPressMsForTest(ms: number | undefined): void {
  defaultLongPressMsOverride = ms === undefined ? null : Math.max(1, Math.floor(ms))
}
export const MOVE_SLOP_PX = 8
export const LONG_PRESS_MOVE_SLOP_PX = MOVE_SLOP_PX
/** Distance (px) per discrete SGR mouse-wheel tick in mobile mouse-reporting TUIs (parity with `tern` `STEP = 20`). */
export const TUI_MOUSE_WHEEL_STEP_PX = 20
export const MIN_FLICK_VELOCITY_PX_MS = 0.28
export const STOP_FLICK_VELOCITY_PX_MS = 0.04
/** Pausing finger still longer than 50ms before lift cancels momentum inertia (zero ghost fling). */
export const FLICK_HOLD_STALE_MS = 50
/** Matches iOS `UIScrollViewDecelerationRateNormal` (`0.998^16 ≈ 0.9685`). */
export const NORMAL_FLICK_FRICTION = 0.968
export const TUI_FLICK_FRICTION = 0.95
export const CONSECUTIVE_FLICK_WINDOW_MS = 350
export const CONSECUTIVE_FLICK_CARRY_FACTOR = 0.75

const DIRECTION_LOCK_PX = 6
const PINCH_STEP_PX = 24
const VELOCITY_WINDOW_MS = 100
const MIN_FLICK_DT_MS = 8

/**
 * Computes uncapped linear end-of-gesture vertical flick velocity (px/ms) from recent `{ y, t }`
 * touch samples. Scans backwards from the release sample to measure true instantaneous release
 * velocity over the nearest interval `>= MIN_FLICK_DT_MS` (avoiding dilution from `touchstart`
 * lag), preferring it over the full window when moving faster in the same direction. Returns `0`
 * when fewer than 2 samples exist, the user paused longer than `FLICK_HOLD_STALE_MS`, the time
 * span is under 8ms, or velocity falls below `MIN_FLICK_VELOCITY_PX_MS`.
 */
export function computeFlickVelocity(
  samples: readonly { y: number; t: number }[],
  now: number,
): number {
  if (samples.length < 2) return 0
  const last = samples[samples.length - 1]!
  if (now - last.t > FLICK_HOLD_STALE_MS) return 0
  const first = samples[0]!
  const dt = last.t - first.t
  if (dt < MIN_FLICK_DT_MS) return 0
  const vWindow = (last.y - first.y) / dt
  let vRelease: number | null = null
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    const s = samples[i]!
    const tailDt = last.t - s.t
    if (tailDt >= MIN_FLICK_DT_MS) {
      vRelease = (last.y - s.y) / tailDt
      break
    }
  }
  const raw =
    vRelease !== null &&
    Math.sign(vRelease) === Math.sign(vWindow) &&
    Math.abs(vRelease) > Math.abs(vWindow)
      ? vRelease
      : vWindow
  if (Math.abs(raw) < MIN_FLICK_VELOCITY_PX_MS) return 0
  return raw
}

/**
 * Stacks residual momentum velocity from an interrupted in-flight flick onto a new
 * same-direction flick released within `CONSECUTIVE_FLICK_WINDOW_MS`, matching native
 * iOS/Android consecutive fast-flick acceleration.
 */
export function combineConsecutiveFlickVelocity(
  nextVelocity: number,
  carryVelocity: number,
  elapsedSinceInterruptMs: number,
): number {
  if (
    nextVelocity !== 0 &&
    carryVelocity !== 0 &&
    elapsedSinceInterruptMs >= 0 &&
    elapsedSinceInterruptMs <= CONSECUTIVE_FLICK_WINDOW_MS &&
    Math.sign(nextVelocity) === Math.sign(carryVelocity)
  ) {
    return nextVelocity + carryVelocity * CONSECUTIVE_FLICK_CARRY_FACTOR
  }
  return nextVelocity
}

function touchDistance(t1: Touch, t2: Touch): number {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY)
}

/**
 * Converts single-finger vertical touch drags on a terminal container into synthetic WheelEvents
 * with rAF momentum inertia scrolling, 320ms long-press in-place drag-selection + auto-copy
 * (when `getTerm` is supplied), and 2-finger pinch zoom.
 */
export function attachTouchInertiaScroll(options: TouchScrollOptions): () => void {
  const {
    container,
    getWheelTarget,
    getTerm,
    disabled,
    onLongPress,
    onSelectionActiveChange,
    onSyntheticDispatch,
    onCopied,
    onPinchZoom,
    onPanStart,
    onPanEnd,
    onVerticalPanDelta,
    panBus,
    longPressMs,
  } = options
  const effectiveLongPressMs = longPressMs ?? defaultLongPressMsOverride ?? LONG_PRESS_MS
  const copyFn = options.copyImpl ?? copyTextPreservingFocus
  let startX = 0
  let startY = 0
  let lastY = 0
  let lastX = 0
  let lastTouchTime = 0
  let tracking = false
  let panStarted = false
  let isSelecting = false
  let wasSelecting = false
  let longPressFired = false
  let scrollDirection: 'vertical' | 'horizontal' | null = null
  let selectionModifiers: TouchSelectionModifiers = { shiftKey: false, altKey: false }
  let pixelRemainder = 0
  let tuiStepAccumulator = 0
  let momentumRaf: number | null = null
  let currentMomentumVelocity = 0
  let carryMomentumVelocity = 0
  let carryMomentumAt = 0
  let longPressTimer: ReturnType<typeof setTimeout> | null = null
  let pinchLastDist: number | null = null
  let samples: Array<{ y: number; t: number }> = []
  let savedTextareaState: {
    textarea: HTMLTextAreaElement
    readOnly: boolean
    inputMode: string
    inputModeAttr: string | null
    ariaDisabledAttr: string | null
  } | null = null

  const runSynthetic = (fn: () => void): void => {
    if (onSyntheticDispatch) {
      onSyntheticDispatch(fn)
    } else {
      fn()
    }
  }

  const stopMomentum = (): void => {
    currentMomentumVelocity = 0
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

  const endPan = (): void => {
    if (panStarted) {
      panStarted = false
      onPanEnd?.()
    }
  }

  const getSelectionTarget = (): EventTarget => getWheelTarget() ?? container

  const lockSelectionTextareaIfUnmanaged = (): void => {
    if (onSelectionActiveChange) return
    const term = getTerm?.()
    const textarea = term?.textarea ?? null
    if (!textarea) return
    savedTextareaState = {
      textarea,
      readOnly: textarea.readOnly,
      inputMode: textarea.inputMode,
      inputModeAttr: textarea.getAttribute('inputmode'),
      ariaDisabledAttr: textarea.getAttribute('aria-disabled'),
    }
    textarea.readOnly = true
    textarea.setAttribute('inputmode', 'none')
    textarea.inputMode = 'none'
    textarea.setAttribute('aria-disabled', 'true')
    textarea.blur()
    term?.blur?.()
  }

  const restoreSelectionTextareaIfUnmanaged = (): void => {
    if (!savedTextareaState) return
    const { textarea, readOnly, inputMode, inputModeAttr, ariaDisabledAttr } = savedTextareaState
    savedTextareaState = null
    textarea.readOnly = readOnly
    textarea.inputMode = inputMode
    if (inputModeAttr === null) textarea.removeAttribute('inputmode')
    else textarea.setAttribute('inputmode', inputModeAttr)
    if (ariaDisabledAttr === null) textarea.removeAttribute('aria-disabled')
    else textarea.setAttribute('aria-disabled', ariaDisabledAttr)
  }

  const startTouchSelection = (point: {
    clientX: number
    clientY: number
    screenX: number
    screenY: number
  }): void => {
    isSelecting = true
    wasSelecting = true
    longPressFired = true
    tracking = false
    scrollDirection = null
    samples = []
    pixelRemainder = 0
    tuiStepAccumulator = 0
    carryMomentumVelocity = 0
    carryMomentumAt = 0
    endPan()
    selectionModifiers = resolveTouchSelectionModifiers(container)
    container.classList.add('term-touch-selecting')
    onSelectionActiveChange?.(true)
    lockSelectionTextareaIfUnmanaged()

    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(40)
      } catch {
        /* ignore */
      }
    }

    const target = getSelectionTarget()
    if (typeof MouseEvent !== 'undefined') {
      runSynthetic(() => {
        target.dispatchEvent(
          new MouseEvent('mousedown', {
            bubbles: true,
            cancelable: true,
            view: typeof window !== 'undefined' ? window : undefined,
            detail: 1,
            clientX: point.clientX,
            clientY: point.clientY,
            screenX: point.screenX,
            screenY: point.screenY,
            button: 0,
            buttons: 1,
            shiftKey: selectionModifiers.shiftKey,
            altKey: selectionModifiers.altKey,
          }),
        )
      })
    }
  }

  const endTouchSelection = (clientX: number, clientY: number): void => {
    if (!isSelecting) return
    isSelecting = false
    const activeModifiers = selectionModifiers
    selectionModifiers = { shiftKey: false, altKey: false }
    container.classList.remove('term-touch-selecting')

    const target = getSelectionTarget()
    if (typeof MouseEvent !== 'undefined') {
      runSynthetic(() => {
        target.dispatchEvent(
          new MouseEvent('mouseup', {
            bubbles: true,
            cancelable: true,
            view: typeof window !== 'undefined' ? window : undefined,
            detail: 1,
            clientX,
            clientY,
            button: 0,
            buttons: 0,
            shiftKey: activeModifiers.shiftKey,
            altKey: activeModifiers.altKey,
          }),
        )
      })
    }

    restoreSelectionTextareaIfUnmanaged()
    onSelectionActiveChange?.(false)

    const term = getTerm?.()
    if (term && term.hasSelection()) {
      const selection = term.getSelection()
      if (selection) {
        void copyFn(selection).then((ok) => {
          if (ok) onCopied?.(selection)
        })
      }
    }
  }

  const emitWheel = (deltaY: number, clientX: number, clientY: number): void => {
    if (isSelecting || wasSelecting) return
    const remaining = onVerticalPanDelta ? onVerticalPanDelta(deltaY) : deltaY
    if (Math.abs(remaining) < 0.01) return
    const target = getWheelTarget()
    if (!target || typeof WheelEvent === 'undefined') return

    if (isMouseReportingActive(container)) {
      pixelRemainder = 0
      if (tuiStepAccumulator !== 0 && Math.sign(remaining) !== Math.sign(tuiStepAccumulator)) {
        tuiStepAccumulator = 0
      }
      tuiStepAccumulator += remaining
      const rawClicks = Math.trunc(tuiStepAccumulator / TUI_MOUSE_WHEEL_STEP_PX)
      if (rawClicks === 0) return
      tuiStepAccumulator -= rawClicks * TUI_MOUSE_WHEEL_STEP_PX
      const clickCount = Math.abs(rawClicks)
      const wheelDelta = rawClicks > 0 ? -1 : 1
      const deltaLineMode = typeof WheelEvent.DOM_DELTA_LINE === 'number' ? WheelEvent.DOM_DELTA_LINE : 1
      runSynthetic(() => {
        for (let i = 0; i < clickCount; i += 1) {
          target.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: wheelDelta,
              deltaMode: deltaLineMode,
              bubbles: true,
              cancelable: true,
              clientX,
              clientY,
            }),
          )
        }
      })
      return
    }

    tuiStepAccumulator = 0
    if (pixelRemainder !== 0 && Math.sign(remaining) !== Math.sign(pixelRemainder)) {
      pixelRemainder = 0
    }
    pixelRemainder += remaining
    const wholePx = Math.trunc(pixelRemainder)
    if (wholePx === 0) return
    pixelRemainder -= wholePx
    const deltaPixelMode = typeof WheelEvent.DOM_DELTA_PIXEL === 'number' ? WheelEvent.DOM_DELTA_PIXEL : 0
    runSynthetic(() => {
      const wheelEvent = new WheelEvent('wheel', {
        deltaY: -wholePx,
        deltaMode: deltaPixelMode,
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
      })
      // @xterm/xterm@6.0's VS Code StandardWheelEvent reads legacy `wheelDeltaY` (120 units = 50px)
      // before `deltaY` on Chromium/WebKit; synthetic `new WheelEvent` leaves `wheelDeltaY === 0`,
      // so set `wheelDeltaY = wholePx * 2.4` for exact 1:1 finger-to-pixel scrolling on all engines.
      Object.defineProperty(wheelEvent, 'wheelDeltaY', {
        value: wholePx * 2.4,
        configurable: true,
      })
      target.dispatchEvent(wheelEvent)
    })
  }

  const onTouchStart = (e: TouchEvent): void => {
    if (Math.abs(currentMomentumVelocity) > MIN_FLICK_VELOCITY_PX_MS) {
      carryMomentumVelocity = currentMomentumVelocity
      carryMomentumAt = performance.now()
    } else {
      carryMomentumVelocity = 0
      carryMomentumAt = 0
    }
    stopMomentum()
    cancelLongPress()
    endPan()
    if (isSelecting) {
      endTouchSelection(lastX, lastY)
    }
    samples = []
    longPressFired = false
    wasSelecting = false
    scrollDirection = null

    if (disabled?.()) {
      tracking = false
      pinchLastDist = null
      carryMomentumVelocity = 0
      carryMomentumAt = 0
      return
    }

    if (e.touches.length === 2 && onPinchZoom) {
      tracking = false
      pinchLastDist = touchDistance(e.touches[0]!, e.touches[1]!)
      carryMomentumVelocity = 0
      carryMomentumAt = 0
      return
    }

    pinchLastDist = null
    if (e.touches.length !== 1) {
      tracking = false
      carryMomentumVelocity = 0
      carryMomentumAt = 0
      return
    }
    const touch = e.touches[0]!
    tracking = true
    startX = touch.clientX
    startY = touch.clientY
    lastY = touch.clientY
    lastX = touch.clientX
    lastTouchTime = performance.now()
    pixelRemainder = 0
    tuiStepAccumulator = 0

    if (getTerm) {
      const pt = {
        clientX: touch.clientX,
        clientY: touch.clientY,
        screenX: touch.screenX,
        screenY: touch.screenY,
      }
      longPressTimer = setTimeout(() => {
        longPressTimer = null
        startTouchSelection(pt)
      }, effectiveLongPressMs)
    } else if (onLongPress) {
      const pt = { clientX: touch.clientX, clientY: touch.clientY }
      longPressTimer = setTimeout(() => {
        longPressTimer = null
        longPressFired = true
        tracking = false
        scrollDirection = null
        carryMomentumVelocity = 0
        carryMomentumAt = 0
        endPan()
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          try {
            navigator.vibrate(25)
          } catch {
            /* ignore */
          }
        }
        onLongPress(pt)
      }, effectiveLongPressMs)
    }
  }

  const onTouchMove = (e: TouchEvent): void => {
    if (disabled?.()) return

    if (e.touches.length === 2 && onPinchZoom) {
      cancelLongPress()
      endPan()
      scrollDirection = null
      carryMomentumVelocity = 0
      carryMomentumAt = 0
      if (isSelecting) {
        endTouchSelection(lastX, lastY)
      }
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

    if (e.touches.length !== 1) return
    const touch = e.touches[0]!

    if (isSelecting) {
      lastX = touch.clientX
      lastY = touch.clientY
      if (e.cancelable) e.preventDefault()
      e.stopPropagation()
      const target = getSelectionTarget()
      if (typeof MouseEvent !== 'undefined') {
        runSynthetic(() => {
          target.dispatchEvent(
            new MouseEvent('mousemove', {
              bubbles: true,
              cancelable: true,
              view: typeof window !== 'undefined' ? window : undefined,
              clientX: touch.clientX,
              clientY: touch.clientY,
              screenX: touch.screenX,
              screenY: touch.screenY,
              button: 0,
              buttons: 1,
              shiftKey: selectionModifiers.shiftKey,
              altKey: selectionModifiers.altKey,
            }),
          )
        })
      }
      return
    }

    if (!tracking || longPressFired || wasSelecting) return
    const deltaX = Math.abs(touch.clientX - startX)
    const deltaY = Math.abs(touch.clientY - startY)
    const movedDist = Math.hypot(touch.clientX - startX, touch.clientY - startY)
    if (movedDist > MOVE_SLOP_PX) {
      cancelLongPress()
    }
    const prevY = lastY
    const dy = touch.clientY - lastY
    lastY = touch.clientY
    lastX = touch.clientX
    const now = performance.now()

    if (scrollDirection === null && (deltaX > DIRECTION_LOCK_PX || deltaY > DIRECTION_LOCK_PX)) {
      scrollDirection = deltaY >= deltaX ? 'vertical' : 'horizontal'
      if (scrollDirection === 'vertical' && samples.length === 0) {
        samples.push({ y: prevY, t: lastTouchTime })
      }
    }
    if (scrollDirection !== 'vertical') {
      if (scrollDirection === 'horizontal') {
        cancelLongPress()
        // Consume native horizontal gesture on the `touch-action: none` canvas (without stopPropagation)
        // so host drawer swipe still bubbles, while preventing mobile Chromium from starting a phantom
        // horizontal fling whose TapSuppressionController eats the first tap (~400ms) in the sidebar.
        if (e.cancelable) e.preventDefault()
      }
      lastTouchTime = now
      return
    }

    cancelLongPress()
    if (e.cancelable) e.preventDefault()
    e.stopPropagation()
    if (!panStarted) {
      panStarted = true
      onPanStart?.()
    }
    samples.push({ y: touch.clientY, t: now })
    const cutoff = now - VELOCITY_WINDOW_MS
    while (samples.length > 0 && samples[0]!.t < cutoff) samples.shift()
    emitWheel(dy, touch.clientX, touch.clientY)
  }

  const finishTouchGesture = (e: TouchEvent, isCancel: boolean): void => {
    cancelLongPress()
    endPan()
    pinchLastDist = null
    const carryVelocity = carryMomentumVelocity
    const carryAt = carryMomentumAt
    carryMomentumVelocity = 0
    carryMomentumAt = 0
    const prevScrollDirection = scrollDirection
    scrollDirection = null
    if (isSelecting) {
      if (!isCancel && e.cancelable) e.preventDefault()
      const endTouch = e.changedTouches?.[0]
      endTouchSelection(endTouch?.clientX ?? lastX, endTouch?.clientY ?? lastY)
      tracking = false
      longPressFired = false
      wasSelecting = false
      samples = []
      return
    }
    if (
      isCancel ||
      wasSelecting ||
      !tracking ||
      longPressFired ||
      prevScrollDirection !== 'vertical'
    ) {
      tracking = false
      longPressFired = false
      wasSelecting = false
      samples = []
      return
    }
    tracking = false
    if (typeof requestAnimationFrame !== 'function') {
      samples = []
      return
    }
    const endNow = performance.now()
    let velocity = combineConsecutiveFlickVelocity(
      computeFlickVelocity(samples, endNow),
      carryVelocity,
      endNow - carryAt,
    )
    samples = []
    if (velocity === 0) return

    const friction = isMouseReportingActive(container)
      ? TUI_FLICK_FRICTION
      : NORMAL_FLICK_FRICTION

    currentMomentumVelocity = velocity
    let prevTime = endNow
    const step = (now: number): void => {
      if (isSelecting || wasSelecting) {
        currentMomentumVelocity = 0
        momentumRaf = null
        return
      }
      const elapsed = Math.min(32, Math.max(1, now - prevTime))
      prevTime = now
      emitWheel(velocity * elapsed, lastX, lastY)
      velocity *= Math.pow(friction, elapsed / 16)
      if (Math.abs(velocity) > STOP_FLICK_VELOCITY_PX_MS) {
        currentMomentumVelocity = velocity
        momentumRaf = requestAnimationFrame(step)
      } else {
        currentMomentumVelocity = 0
        momentumRaf = null
      }
    }
    momentumRaf = requestAnimationFrame(step)
  }

  const onTouchEnd = (e: TouchEvent): void => finishTouchGesture(e, false)
  const onTouchCancel = (e: TouchEvent): void => finishTouchGesture(e, true)

  container.addEventListener('touchstart', onTouchStart, { passive: true })
  container.addEventListener('touchmove', onTouchMove, { passive: false, capture: true })
  container.addEventListener('touchend', onTouchEnd, { passive: false })
  container.addEventListener('touchcancel', onTouchCancel, { passive: true })

  const unsubPanReset = panBus
    ? panBus.subscribeResetToCursor((mode) => {
        if (mode === 'always') {
          carryMomentumVelocity = 0
          carryMomentumAt = 0
          stopMomentum()
        }
      })
    : null

  return () => {
    unsubPanReset?.()
    carryMomentumVelocity = 0
    carryMomentumAt = 0
    stopMomentum()
    cancelLongPress()
    endPan()
    if (isSelecting) {
      isSelecting = false
      selectionModifiers = { shiftKey: false, altKey: false }
      container.classList.remove('term-touch-selecting')
      restoreSelectionTextareaIfUnmanaged()
      onSelectionActiveChange?.(false)
    }
    container.removeEventListener('touchstart', onTouchStart)
    container.removeEventListener('touchmove', onTouchMove, { capture: true })
    container.removeEventListener('touchend', onTouchEnd)
    container.removeEventListener('touchcancel', onTouchCancel)
  }
}

// ---------------------------------------------------------------------------
// GPU `translate3d` Mobile Viewport Pan (keeps cursor & TUI dropdown visible)
// ---------------------------------------------------------------------------

export interface MobilePanTermMetrics {
  rows: number
  cursorY: number
  cellHeight?: number
  contentBottomRow?: number
  isScrolledUpInNormalBuffer?: boolean
}

export interface MobileViewportPanOptions {
  /** Override visible height reader (defaults to `panBus.getVisibleHeight()` or `visualViewport`). */
  getVisibleHeight?: () => number
  /** Override locked canvas height reader (defaults to `viewportEl.offsetHeight`). */
  getLockedHeight?: () => number
  /** Imperative visible-height & reset event bus. */
  panBus?: MobileStagePanBus
  /** Public xterm metrics reader for exact cursor + TUI dropdown pan offsets. */
  getTermMetrics?: () => MobilePanTermMetrics | null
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

/**
 * Smoothly shifts the locked full-height terminal canvas via GPU `transform: translate3d(0, -offsetPx, 0)`
 * while a mobile soft keyboard or bottom panel reduces visible height, lifting both the active cursor
 * line and any attached TUI dropdown into view without resizing remote `tmux` rows.
 */
export function attachMobileViewportPan(
  viewportEl: HTMLElement,
  getCursorRowRatio: () => number,
  options?: MobileViewportPanOptions,
): MobileViewportPanController {
  let active = false
  let offsetPx = 0
  let userPanned = false
  let isDragging = false
  let disposed = false
  let rafId: number | null = null

  const panBus = options?.panBus

  const readLockedHeight = (): number => {
    if (options?.getLockedHeight) return options.getLockedHeight()
    const rect = viewportEl.getBoundingClientRect()
    return Math.max(viewportEl.offsetHeight, Math.round(rect.height))
  }

  const readVisibleHeight = (lockedHeight: number): number => {
    if (options?.getVisibleHeight) return options.getVisibleHeight()
    if (panBus) {
      const raw = panBus.getVisibleHeight()
      return raw > 0 ? raw : lockedHeight
    }
    if (typeof window === 'undefined') return lockedHeight
    const vv = window.visualViewport
    const top = viewportEl.getBoundingClientRect().top
    const viewportBottom = vv ? vv.height : window.innerHeight
    return Math.max(0, Math.round(viewportBottom - Math.max(0, top)))
  }

  const applyTransform = (nextOffset: number, animate: boolean): void => {
    const clamped = Math.max(0, Math.round(nextOffset))
    offsetPx = clamped
    viewportEl.style.transition =
      animate && !isDragging && clamped >= 0 ? PAN_TRANSITION_CSS : 'none'
    viewportEl.style.transform = clamped > 0 ? `translate3d(0, -${clamped}px, 0)` : ''
  }

  const computeTargetOffset = (): { target: number; maxOffset: number } => {
    const lockedHeight = readLockedHeight()
    const visibleHeight = readVisibleHeight(lockedHeight)
    const maxOffset = Math.max(0, lockedHeight - visibleHeight)
    if (maxOffset <= 0 || lockedHeight <= 0 || visibleHeight <= 0) {
      return { target: 0, maxOffset: 0 }
    }

    const metrics = options?.getTermMetrics?.() ?? null
    if (metrics && metrics.rows > 0) {
      const target = computeCursorPanOffset({
        lockedHeight,
        visibleHeight,
        rows: metrics.rows,
        cursorY: metrics.cursorY,
        cellHeight: metrics.cellHeight,
        contentBottomRow: metrics.contentBottomRow,
      })
      return { target, maxOffset }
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
      applyTransform(Math.min(maxOffset, Math.max(0, offsetPx)), animate)
      return
    }
    applyTransform(target, animate)
  }

  const scheduleSync = (): void => {
    if (disposed || !active || userPanned || isDragging) return
    const metrics = options?.getTermMetrics?.() ?? null
    if (metrics?.isScrolledUpInNormalBuffer) return
    const lockedHeight = readLockedHeight()
    const visibleHeight = readVisibleHeight(lockedHeight)
    if (lockedHeight - visibleHeight <= 0) return

    if (typeof requestAnimationFrame !== 'function') {
      sync(true)
      return
    }
    if (rafId !== null) return
    rafId = requestAnimationFrame(() => {
      rafId = null
      if (disposed || !active || userPanned || isDragging) return
      const curMetrics = options?.getTermMetrics?.() ?? null
      if (curMetrics?.isScrolledUpInNormalBuffer) return
      sync(true)
    })
  }

  const reset = (mode: PanResetMode = 'always'): void => {
    if (disposed || !active || isDragging) return
    if (mode === 'if-above-cursor' && userPanned) {
      const { target } = computeTargetOffset()
      if (offsetPx >= target - CURSOR_SNAP_TOLERANCE_PX) {
        return
      }
    }
    userPanned = false
    sync(true)
  }

  const unsubHeight = panBus
    ? panBus.subscribeVisibleHeight(() => {
        if (!disposed && active && !isDragging) {
          sync(true)
        }
      })
    : null
  const unsubReset = panBus
    ? panBus.subscribeResetToCursor((mode) => {
        reset(mode)
      })
    : null

  const vv = !panBus && typeof window !== 'undefined' ? window.visualViewport : null
  const handleVvEvent = (): void => {
    if (disposed || !active || isDragging) return
    sync(true)
  }
  if (vv) {
    vv.addEventListener('resize', handleVvEvent)
    vv.addEventListener('scroll', handleVvEvent)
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
        sync(false)
      }
    },
    sync,
    scheduleSync,
    reset,
    onPanStart(): void {
      isDragging = true
      viewportEl.style.transition = 'none'
    },
    onPanEnd(): void {
      isDragging = false
    },
    consumeVerticalDelta(deltaY: number): number {
      if (disposed || !active) return deltaY
      const { target, maxOffset } = computeTargetOffset()
      if (maxOffset <= 0) return deltaY
      const result = applyTouchPanDelta(offsetPx, maxOffset, deltaY, target, userPanned)
      userPanned = result.userPanned
      if (result.nextOffsetY !== offsetPx) {
        applyTransform(result.nextOffsetY, false)
      }
      return result.remainingDeltaY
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
      unsubHeight?.()
      unsubReset?.()
      if (vv) {
        vv.removeEventListener('resize', handleVvEvent)
        vv.removeEventListener('scroll', handleVvEvent)
      }
      viewportEl.style.transform = ''
      viewportEl.style.transition = ''
    },
  }
}

// ---------------------------------------------------------------------------
// Visual Viewport Scroll Reset & `data-keyboard-visible` Sync (tern 1:1)
// ---------------------------------------------------------------------------

export interface VisualViewportSyncInfo {
  height: number
  keyboardOpen: boolean
  offsetTop: number
}

export interface VisualViewportSyncOptions {
  onResize?: (info: VisualViewportSyncInfo) => void
  onScrollReset?: () => void
}

// Preserves the known full-screen maxHeight baseline per viewport object across
// React `<Activity mode="hidden">` hide/wake cycles and sibling terminal mounts
// while keeping freshly mocked test viewports isolated.
const sharedKeyboardTrackers = new WeakMap<object, KeyboardHeightTracker>()

function getKeyboardTrackerForViewport(key: object): KeyboardHeightTracker {
  let tracker = sharedKeyboardTrackers.get(key)
  if (!tracker) {
    tracker = { width: 0, maxHeight: 0 }
    sharedKeyboardTrackers.set(key, tracker)
  }
  return tracker
}

/**
 * Observes `window.visualViewport` `resize` and `scroll` (matching `tern`'s `useVisualViewport`):
 * - Immediately resets stray Safari/Chrome page scroll (`window.scrollTo(0, 0)`) and invokes `onScrollReset`
 *   so hidden native container `scrollTop` offsets never linger after keyboard open/close;
 * - Syncs `--term-vv-offset-top` and `--term-vv-height` (with 2px delta filter);
 * - Toggles `data-keyboard-visible` on `target` using `isOsKeyboardVisible` and notifies `onResize`.
 */
export function attachVisualViewportSync(
  target: HTMLElement,
  onResizeOrOptions?: ((info: VisualViewportSyncInfo) => void) | VisualViewportSyncOptions,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const opts: VisualViewportSyncOptions =
    typeof onResizeOrOptions === 'function'
      ? { onResize: onResizeOrOptions }
      : (onResizeOrOptions ?? {})

  const vv = window.visualViewport
  let raf: number | null = null
  let lastAppliedHeight = 0
  let lastAppliedOffsetTop = -1
  let lastKeyboardOpen: boolean | null = null
  const keyboardTracker = getKeyboardTrackerForViewport(vv ?? window)

  const syncOffsetTop = (): number => {
    const offsetTop = Math.max(0, Math.round(vv?.offsetTop ?? 0))
    if (lastAppliedOffsetTop === -1 || Math.abs(offsetTop - lastAppliedOffsetTop) >= 1) {
      lastAppliedOffsetTop = offsetTop
      target.style.setProperty('--term-vv-offset-top', `${offsetTop}px`)
    }
    return offsetTop
  }

  const resetViewportScroll = (): number => {
    if (window.scrollY !== 0 || window.scrollX !== 0) {
      window.scrollTo(0, 0)
    }
    const offsetTop = syncOffsetTop()
    opts.onScrollReset?.()
    return offsetTop
  }

  const updateCssViewport = (): void => {
    raf = null
    const width = Math.round(vv?.width ?? window.innerWidth)
    const height = Math.round(vv?.height ?? window.innerHeight)

    const isInitial = lastAppliedHeight === 0
    const heightDelta = Math.abs(height - lastAppliedHeight)
    if (height > 0 && (isInitial || heightDelta >= 2)) {
      lastAppliedHeight = height
      target.style.setProperty('--term-vv-height', `${height}px`)
    }

    const keyboardOpen = isOsKeyboardVisible(
      width,
      height,
      Math.round(window.innerHeight),
      keyboardTracker,
    )
    target.toggleAttribute('data-keyboard-visible', keyboardOpen)
    const offsetTop = resetViewportScroll()

    const keyboardChanged = lastKeyboardOpen !== keyboardOpen
    if (isInitial || heightDelta >= 2 || keyboardChanged) {
      lastKeyboardOpen = keyboardOpen
      opts.onResize?.({ height, keyboardOpen, offsetTop })
    }
  }

  const scheduleUpdate = (): void => {
    if (raf !== null) return
    if (typeof requestAnimationFrame === 'function') {
      raf = requestAnimationFrame(updateCssViewport)
    } else {
      updateCssViewport()
    }
  }

  if (vv) {
    vv.addEventListener('resize', scheduleUpdate)
    vv.addEventListener('scroll', resetViewportScroll)
  }
  window.addEventListener('resize', scheduleUpdate)
  window.addEventListener('orientationchange', scheduleUpdate)
  updateCssViewport()

  return () => {
    if (raf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(raf)
      raf = null
    }
    if (vv) {
      vv.removeEventListener('resize', scheduleUpdate)
      vv.removeEventListener('scroll', resetViewportScroll)
    }
    window.removeEventListener('resize', scheduleUpdate)
    window.removeEventListener('orientationchange', scheduleUpdate)
    target.style.removeProperty('--term-vv-height')
    target.style.removeProperty('--term-vv-offset-top')
    target.removeAttribute('data-keyboard-visible')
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

export interface AutoFocusTerminalGuardInput {
  active: boolean
  isMobile: boolean
  autoFocusOnActivate: boolean
  blocked: boolean
  container: HTMLElement | null
}

function isEditableOutsideContainer(activeEl: Element | null, container: HTMLElement): boolean {
  if (!activeEl || container.contains(activeEl)) return false
  const tag = activeEl.tagName.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if ((activeEl as HTMLElement).isContentEditable) return true
  const role = activeEl.getAttribute('role')
  if (role === 'textbox' || role === 'combobox' || role === 'searchbox') return true
  if (typeof activeEl.closest === 'function') {
    if (activeEl.closest('[role="menu"], [role="listbox"]')) return true
  }
  return false
}

/**
 * Pure guard for PC default terminal auto-focus:
 * - Never auto-focuses on mobile (`<= 860px` or coarse pointer) so the OS keyboard never pops up.
 * - Never steals focus from open dialogs/drawers/popovers or editable inputs outside this terminal
 *   (e.g. Conversation Composer in split screen, sidebar SearchBox, or SendBox).
 */
export function shouldAutoFocusTerminalCanvas(input: AutoFocusTerminalGuardInput): boolean {
  if (!input.active || input.isMobile || !input.autoFocusOnActivate || input.blocked) {
    return false
  }
  if (typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden') return false
  const container = input.container
  if (!container || !container.isConnected) return false

  if (typeof document.querySelectorAll === 'function') {
    const openDialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]')
    for (const dialog of openDialogs) {
      if (!dialog.contains(container)) {
        return false
      }
    }
  }

  if (isEditableOutsideContainer(document.activeElement, container)) {
    return false
  }

  return true
}
