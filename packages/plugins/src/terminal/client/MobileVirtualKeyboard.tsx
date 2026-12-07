/**
 * Upgraded 3-layout self-drawn mobile virtual keyboard (`MobileVirtualKeyboard`):
 * - Full `abc` (QWERTY), `123` (numbers + common terminal punctuation), `sym` (brackets/pipes/
 *   backticks/operators), plus `fn` (F1-F12 & navigation) layers;
 * - 3-state Shift (`off` -> `once` -> `locked` on double-tap within 300ms);
 * - Backspace hold repeat (`350ms` delay, `70ms` interval) and pointer slide-off cancel (`> 20px`);
 * - Every key prevents default on `pointerdown` / `mousedown` / `touchstart` so OS native keyboard
 *   never steals focus or pops up;
 * - Zero Emoji (all icons via `<HelmxIcon>`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type TouchEvent,
} from 'react'
import { HelmxIcon } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { applyCtrlModifier } from './mobile-helpers.ts'
import {
  TERMINAL_INPUT_COPY,
  applyMobileModifiersToInput,
  hasActiveMobileModifier,
  type MobileModifierMode,
  type MobileModifierName,
  type MobileModifierState,
} from './keybindings.ts'

export type VirtualKeyboardLayout = 'abc' | '123' | 'sym' | 'fn'
export type VirtualKeyboardShiftState = 'off' | 'once' | 'locked'

export interface MobileVirtualKeyboardProps {
  disabled?: boolean
  ctrlActive?: boolean
  /** Optional unified 3-modifier state synced with the mobile keybar (`ctrl`/`alt`/`shift`). */
  modifiers?: MobileModifierState
  /** Called when tapping Shift inside the keyboard while synced to the keybar. */
  onModifierTap?: (mod: MobileModifierName) => void
  /** Consumes one-shot modifiers after a character key emits. */
  onConsumeModifiers?: () => void
  /** When true, renders embedded inside the unified Bottom Deck (no duplicate top border / FN / close). */
  embedded?: boolean
  onInput: (sequence: string) => void
  onBackspace: () => void
  onEnter: () => void
  onConsumeCtrl?: () => void
  onClose?: () => void
  className?: string
}

interface PointerTracker {
  startX: number
  startY: number
  slotId: string
  value: string
  isChar: boolean
  cancelled: boolean
}

interface FnKeyItem {
  id: string
  label: string
  sequence: string
}

const CHAR_ROWS: Record<Exclude<VirtualKeyboardLayout, 'fn'>, readonly (readonly string[])[]> = {
  abc: [
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
  ],
  '123': [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"'],
    ['.', ',', '?', '!', "'"],
  ],
  sym: [
    ['[', ']', '{', '}', '#', '%', '^', '*', '+', '='],
    ['_', '\\', '|', '~', '<', '>', '`', '$', '/', ':'],
    ['.', ',', '?', '!', "'"],
  ],
}

const FN_ROWS: readonly (readonly FnKeyItem[])[] = [
  [
    { id: 'f1', label: 'F1', sequence: '\x1bOP' },
    { id: 'f2', label: 'F2', sequence: '\x1bOQ' },
    { id: 'f3', label: 'F3', sequence: '\x1bOR' },
    { id: 'f4', label: 'F4', sequence: '\x1bOS' },
    { id: 'f5', label: 'F5', sequence: '\x1b[15~' },
    { id: 'f6', label: 'F6', sequence: '\x1b[17~' },
  ],
  [
    { id: 'f7', label: 'F7', sequence: '\x1b[18~' },
    { id: 'f8', label: 'F8', sequence: '\x1b[19~' },
    { id: 'f9', label: 'F9', sequence: '\x1b[20~' },
    { id: 'f10', label: 'F10', sequence: '\x1b[21~' },
    { id: 'f11', label: 'F11', sequence: '\x1b[23~' },
    { id: 'f12', label: 'F12', sequence: '\x1b[24~' },
  ],
  [
    { id: 'esc', label: 'ESC', sequence: '\x1b' },
    { id: 'tab', label: 'TAB', sequence: '\t' },
    { id: 'home', label: 'Home', sequence: '\x1b[H' },
    { id: 'end', label: 'End', sequence: '\x1b[F' },
    { id: 'pgup', label: 'PgUp', sequence: '\x1b[5~' },
    { id: 'pgdn', label: 'PgDn', sequence: '\x1b[6~' },
    { id: 'ins', label: 'Ins', sequence: '\x1b[2~' },
    { id: 'del', label: 'Del', sequence: '\x1b[3~' },
  ],
]

const FN_ARROW_KEYS: readonly FnKeyItem[] = [
  { id: 'arrow-left', label: '←', sequence: '\x1b[D' },
  { id: 'arrow-down', label: '↓', sequence: '\x1b[B' },
  { id: 'arrow-up', label: '↑', sequence: '\x1b[A' },
  { id: 'arrow-right', label: '→', sequence: '\x1b[C' },
]

const BACKSPACE_REPEAT_DELAY_MS = 350
const BACKSPACE_REPEAT_INTERVAL_MS = 70
const SHIFT_DOUBLE_TAP_MS = 300
const SLIDE_CANCEL_THRESHOLD_PX = 20
const POINTER_CLICK_DEDUP_MS = 80

function preventFocusEvent(
  e: PointerEvent<HTMLElement> | MouseEvent<HTMLElement> | TouchEvent<HTMLElement>,
): void {
  if ('cancelable' in e && e.cancelable === false) return
  e.preventDefault()
}

export function MobileVirtualKeyboard({
  disabled = false,
  ctrlActive = false,
  modifiers,
  onModifierTap,
  onConsumeModifiers,
  embedded = false,
  onInput,
  onBackspace,
  onEnter,
  onConsumeCtrl,
  onClose,
  className,
}: MobileVirtualKeyboardProps): ReactNode {
  const t = usePluginTranslator()
  const [layout, setLayout] = useState<VirtualKeyboardLayout>('abc')
  const [internalShift, setInternalShift] = useState<VirtualKeyboardShiftState>('off')
  const [pressedSlots, setPressedSlots] = useState<ReadonlySet<string>>(() => new Set())
  const [previewSlot, setPreviewSlot] = useState<string | null>(null)
  const [backspacePressed, setBackspacePressed] = useState(false)

  const shift: VirtualKeyboardShiftState = modifiers ? modifiers.shift : internalShift
  const effectiveCtrlActive = modifiers ? modifiers.ctrl !== 'off' : ctrlActive

  const getModifierAriaLabel = (label: string, mode: MobileModifierMode): string => {
    if (mode === 'locked') {
      if (label === 'Ctrl') return t(TERMINAL_INPUT_COPY.ctrlLocked)
      return `${label} ${t(TERMINAL_INPUT_COPY.modifierLockedSuffix)}`
    }
    if (mode === 'once') {
      return `${label} ${t(TERMINAL_INPUT_COPY.modifierOnceSuffix)}`
    }
    return label
  }

  const trackersRef = useRef<Map<number, PointerTracker>>(new Map())
  const lastShiftTapAtRef = useRef(0)
  const lastPointerHandledRef = useRef<{ slotId: string; at: number } | null>(null)
  const backspaceStartRef = useRef<{ pointerId: number; x: number; y: number; cancelled: boolean } | null>(
    null,
  )
  const backspaceDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const backspaceIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const onBackspaceRef = useRef(onBackspace)
  onBackspaceRef.current = onBackspace

  const clearBackspaceTimers = useCallback((): void => {
    if (backspaceDelayRef.current !== null) {
      clearTimeout(backspaceDelayRef.current)
      backspaceDelayRef.current = null
    }
    if (backspaceIntervalRef.current !== null) {
      clearInterval(backspaceIntervalRef.current)
      backspaceIntervalRef.current = null
    }
    backspaceStartRef.current = null
    setBackspacePressed(false)
  }, [])

  useEffect(() => clearBackspaceTimers, [clearBackspaceTimers])

  useEffect(() => {
    if (disabled) clearBackspaceTimers()
  }, [disabled, clearBackspaceTimers])

  const releaseSlotVisual = useCallback((slotId: string): void => {
    setPressedSlots((prev) => {
      if (!prev.has(slotId)) return prev
      const next = new Set(prev)
      next.delete(slotId)
      return next
    })
    setPreviewSlot((curr) => (curr === slotId ? null : curr))
  }, [])

  const emitChar = useCallback(
    (ch: string): void => {
      if (disabled) return
      if (modifiers) {
        if (hasActiveMobileModifier(modifiers)) {
          const encoded = applyMobileModifiersToInput(ch, modifiers)
          onInput(encoded)
          onConsumeModifiers?.()
          return
        }
        onInput(ch)
        return
      }
      const resolved = layout === 'abc' && shift !== 'off' ? ch.toUpperCase() : ch
      const finalSeq = effectiveCtrlActive ? applyCtrlModifier(resolved) : resolved
      onInput(finalSeq)
      if (effectiveCtrlActive) onConsumeCtrl?.()
      if (shift === 'once') setInternalShift('off')
    },
    [disabled, modifiers, layout, shift, effectiveCtrlActive, onInput, onConsumeModifiers, onConsumeCtrl],
  )

  const handleShiftPress = useCallback((): void => {
    if (disabled) return
    if (modifiers && onModifierTap) {
      onModifierTap('shift')
      return
    }
    const now = Date.now()
    const elapsed = now - lastShiftTapAtRef.current
    lastShiftTapAtRef.current = now

    setInternalShift((prev) => {
      if (prev === 'off') return 'once'
      if (prev === 'once') return elapsed <= SHIFT_DOUBLE_TAP_MS ? 'locked' : 'off'
      return 'off'
    })
  }, [disabled, modifiers, onModifierTap])

  const handleKeyPointerDown = (
    e: PointerEvent<HTMLButtonElement>,
    slotId: string,
    value: string,
    isChar: boolean,
  ): void => {
    e.preventDefault()
    if (disabled) return
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId)
    } catch {
      // Ignore synthetic pointer ids without active browser capture.
    }
    trackersRef.current.set(e.pointerId, {
      startX: e.clientX,
      startY: e.clientY,
      slotId,
      value,
      isChar,
      cancelled: false,
    })
    setPressedSlots((prev) => {
      if (prev.has(slotId)) return prev
      const next = new Set(prev)
      next.add(slotId)
      return next
    })
    setPreviewSlot(slotId)
  }

  const handleKeyPointerMove = (e: PointerEvent<HTMLButtonElement>): void => {
    const tracker = trackersRef.current.get(e.pointerId)
    if (!tracker || tracker.cancelled) return
    const dx = Math.abs(e.clientX - tracker.startX)
    const dy = Math.abs(e.clientY - tracker.startY)
    if (dx > SLIDE_CANCEL_THRESHOLD_PX || dy > SLIDE_CANCEL_THRESHOLD_PX) {
      tracker.cancelled = true
      releaseSlotVisual(tracker.slotId)
    }
  }

  const handleKeyPointerUp = (e: PointerEvent<HTMLButtonElement>): void => {
    const tracker = trackersRef.current.get(e.pointerId)
    trackersRef.current.delete(e.pointerId)
    if (tracker) {
      releaseSlotVisual(tracker.slotId)
    }
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      // Ignore synthetic capture release errors.
    }

    if (!tracker) return
    lastPointerHandledRef.current = { slotId: tracker.slotId, at: Date.now() }
    if (!tracker.cancelled && !disabled) {
      if (tracker.isChar) {
        emitChar(tracker.value)
      } else {
        onInput(tracker.value)
      }
    }
  }

  const handleKeyPointerCancel = (e: PointerEvent<HTMLButtonElement>): void => {
    const tracker = trackersRef.current.get(e.pointerId)
    trackersRef.current.delete(e.pointerId)
    if (tracker) {
      releaseSlotVisual(tracker.slotId)
      lastPointerHandledRef.current = { slotId: tracker.slotId, at: Date.now() }
    }
  }

  const handleKeyClickFallback = (slotId: string, value: string, isChar: boolean): void => {
    if (disabled) return
    const recent = lastPointerHandledRef.current
    if (recent && recent.slotId === slotId && Date.now() - recent.at < POINTER_CLICK_DEDUP_MS) {
      return
    }
    if (isChar) {
      emitChar(value)
    } else {
      onInput(value)
    }
  }

  const handleBackspacePointerDown = (e: PointerEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    if (disabled) return
    clearBackspaceTimers()
    backspaceStartRef.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      cancelled: false,
    }
    setBackspacePressed(true)
    onBackspaceRef.current()
    lastPointerHandledRef.current = { slotId: 'vk-backspace', at: Date.now() }

    backspaceDelayRef.current = setTimeout(() => {
      backspaceDelayRef.current = null
      if (!backspaceStartRef.current || backspaceStartRef.current.cancelled) return
      onBackspaceRef.current()
      backspaceIntervalRef.current = setInterval(() => {
        if (!backspaceStartRef.current || backspaceStartRef.current.cancelled) {
          clearBackspaceTimers()
          return
        }
        onBackspaceRef.current()
      }, BACKSPACE_REPEAT_INTERVAL_MS)
    }, BACKSPACE_REPEAT_DELAY_MS)
  }

  const handleBackspacePointerMove = (e: PointerEvent<HTMLButtonElement>): void => {
    const start = backspaceStartRef.current
    if (!start || start.pointerId !== e.pointerId || start.cancelled) return
    const dx = Math.abs(e.clientX - start.x)
    const dy = Math.abs(e.clientY - start.y)
    if (dx > SLIDE_CANCEL_THRESHOLD_PX || dy > SLIDE_CANCEL_THRESHOLD_PX) {
      start.cancelled = true
      clearBackspaceTimers()
    }
  }

  const handleBackspaceClickFallback = (): void => {
    if (disabled) return
    const recent = lastPointerHandledRef.current
    if (recent && recent.slotId === 'vk-backspace' && Date.now() - recent.at < POINTER_CLICK_DEDUP_MS) {
      return
    }
    onBackspaceRef.current()
  }

  const renderCharButton = (ch: string, rowIdx: number, colIdx: number): ReactNode => {
    const display = layout === 'abc' && shift !== 'off' ? ch.toUpperCase() : ch
    const slotId = `vk-${layout}-${rowIdx}-${colIdx}`
    const isPressed = pressedSlots.has(slotId)
    const showPreview = isPressed && previewSlot === slotId

    return (
      <div key={slotId} className="term-vk-key-slot">
        {showPreview ? (
          <div className="term-vk-preview" aria-hidden="true">
            {display}
          </div>
        ) : null}
        <button
          type="button"
          disabled={disabled}
          className={`term-vk-key${isPressed ? ' term-vk-key--pressed' : ''}`}
          onPointerDown={(e) => handleKeyPointerDown(e, slotId, ch, true)}
          onPointerMove={handleKeyPointerMove}
          onPointerUp={handleKeyPointerUp}
          onPointerCancel={handleKeyPointerCancel}
          onMouseDown={preventFocusEvent}
          onTouchStart={preventFocusEvent}
          onClick={() => handleKeyClickFallback(slotId, ch, true)}
        >
          {display}
        </button>
      </div>
    )
  }

  const renderCharRows = (charLayout: Exclude<VirtualKeyboardLayout, 'fn'>): ReactNode => {
    const rows = CHAR_ROWS[charLayout]
    const shiftClass =
      shift === 'locked'
        ? ' term-vk-key--shift-locked'
        : shift === 'once'
          ? ' term-vk-key--shift-once'
          : ''

    return (
      <>
        <div className="term-vk-row">
          {rows[0]!.map((ch, idx) => renderCharButton(ch, 0, idx))}
        </div>
        <div className={`term-vk-row${charLayout === 'abc' ? ' term-vk-row--indent' : ''}`}>
          {rows[1]!.map((ch, idx) => renderCharButton(ch, 1, idx))}
        </div>
        <div className="term-vk-row">
          {charLayout === 'abc' ? (
            <button
              type="button"
              disabled={disabled}
              className={`term-vk-key term-vk-key--mod term-vk-key--side-abc${shiftClass}`}
              aria-label={t(TERMINAL_INPUT_COPY.vkShift)}
              aria-pressed={shift !== 'off'}
              data-shift-state={shift}
              data-testid="vk-shift-key"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onTouchStart={preventFocusEvent}
              onClick={handleShiftPress}
            >
              <HelmxIcon name="arrow-up" size={16} />
              {shift === 'once' ? (
                <span className="term-keycap-once-dot" aria-hidden="true" />
              ) : shift === 'locked' ? (
                <span className="term-vk-caps-bar" aria-hidden="true" />
              ) : null}
            </button>
          ) : (
            <button
              type="button"
              disabled={disabled}
              className="term-vk-key term-vk-key--mod term-vk-key--side-sym"
              data-testid="vk-sym-toggle"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onTouchStart={preventFocusEvent}
              onClick={() => setLayout(charLayout === '123' ? 'sym' : '123')}
            >
              {charLayout === '123' ? '#+=' : '123'}
            </button>
          )}
          {rows[2]!.map((ch, idx) => renderCharButton(ch, 2, idx))}
          <button
            type="button"
            disabled={disabled}
            className={`term-vk-key term-vk-key--mod ${charLayout === 'abc' ? 'term-vk-key--side-abc' : 'term-vk-key--side-sym'}${backspacePressed ? ' term-vk-key--pressed' : ''}`}
            aria-label={t(TERMINAL_INPUT_COPY.vkBackspace)}
            data-testid="vk-backspace-key"
            onPointerDown={handleBackspacePointerDown}
            onPointerMove={handleBackspacePointerMove}
            onPointerUp={clearBackspaceTimers}
            onPointerCancel={clearBackspaceTimers}
            onPointerLeave={clearBackspaceTimers}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={handleBackspaceClickFallback}
          >
            <HelmxIcon name="delete" size={16} />
          </button>
        </div>
      </>
    )
  }

  return (
    <div
      className={`term-vk-root${embedded ? ' term-vk-root--embedded' : ''}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={t(TERMINAL_INPUT_COPY.vkLabel)}
      data-testid="terminal-virtual-keyboard"
      data-layout={layout}
      onMouseDown={preventFocusEvent}
      onPointerDown={preventFocusEvent}
      onTouchStart={preventFocusEvent}
    >
      {layout === 'fn' ? (
        <>
          {FN_ROWS.map((row, rowIdx) => (
            <div key={rowIdx} className="term-vk-row">
              {row.map((item) => {
                const slotId = `vk-fn-${item.id}`
                const isPressed = pressedSlots.has(slotId)
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={disabled}
                    className={`term-vk-key term-vk-key--fn${isPressed ? ' term-vk-key--pressed' : ''}`}
                    onPointerDown={(e) => handleKeyPointerDown(e, slotId, item.sequence, false)}
                    onPointerMove={handleKeyPointerMove}
                    onPointerUp={handleKeyPointerUp}
                    onPointerCancel={handleKeyPointerCancel}
                    onMouseDown={preventFocusEvent}
                    onTouchStart={preventFocusEvent}
                    onClick={() => handleKeyClickFallback(slotId, item.sequence, false)}
                  >
                    {item.label}
                  </button>
                )
              })}
            </div>
          ))}
        </>
      ) : (
        renderCharRows(layout)
      )}

      <div className="term-vk-row">
        <button
          type="button"
          disabled={disabled}
          className="term-vk-key term-vk-key--mod term-vk-key--w13"
          data-testid="vk-layout-toggle"
          onPointerDown={preventFocusEvent}
          onMouseDown={preventFocusEvent}
          onTouchStart={preventFocusEvent}
          onClick={() => setLayout((prev) => (prev === 'abc' ? '123' : 'abc'))}
        >
          {layout === 'abc' ? '123' : 'ABC'}
        </button>
        {!embedded ? (
          <button
            type="button"
            disabled={disabled}
            className={`term-vk-key term-vk-key--mod term-vk-key--w11${layout === 'fn' ? ' term-vk-key--active' : ''}`}
            aria-pressed={layout === 'fn'}
            data-testid="vk-fn-toggle"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => setLayout((prev) => (prev === 'fn' ? 'abc' : 'fn'))}
          >
            FN
          </button>
        ) : null}
        {layout === 'fn' ? (
          <div className="term-vk-arrow-group" data-testid="vk-fn-arrows">
            {FN_ARROW_KEYS.map((arrow) => (
              <button
                key={arrow.id}
                type="button"
                disabled={disabled}
                className="term-vk-key"
                aria-label={arrow.label}
                onPointerDown={preventFocusEvent}
                onMouseDown={preventFocusEvent}
                onTouchStart={preventFocusEvent}
                onClick={() => {
                  if (!disabled) onInput(arrow.sequence)
                }}
              >
                {arrow.label}
              </button>
            ))}
          </div>
        ) : (
          <>
            {modifiers && onModifierTap ? (
              <>
                <button
                  type="button"
                  disabled={disabled}
                  className={`term-vk-key term-vk-key--mod term-vk-key--w12${modifiers.ctrl === 'locked' ? ' term-vk-key--shift-locked' : modifiers.ctrl === 'once' ? ' term-vk-key--shift-once' : ''}`}
                  aria-label={getModifierAriaLabel('Ctrl', modifiers.ctrl)}
                  aria-pressed={modifiers.ctrl !== 'off'}
                  data-modifier-mode={modifiers.ctrl}
                  data-testid="vk-ctrl-key"
                  onPointerDown={preventFocusEvent}
                  onMouseDown={preventFocusEvent}
                  onTouchStart={preventFocusEvent}
                  onClick={() => onModifierTap('ctrl')}
                >
                  <span>Ctrl</span>
                  {modifiers.ctrl === 'once' ? (
                    <span className="term-keycap-once-dot" aria-hidden="true" />
                  ) : modifiers.ctrl === 'locked' ? (
                    <span className="term-vk-caps-bar" aria-hidden="true" />
                  ) : null}
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  className={`term-vk-key term-vk-key--mod term-vk-key--w11${modifiers.alt === 'locked' ? ' term-vk-key--shift-locked' : modifiers.alt === 'once' ? ' term-vk-key--shift-once' : ''}`}
                  aria-label={getModifierAriaLabel('Alt', modifiers.alt)}
                  aria-pressed={modifiers.alt !== 'off'}
                  data-modifier-mode={modifiers.alt}
                  data-testid="vk-alt-key"
                  onPointerDown={preventFocusEvent}
                  onMouseDown={preventFocusEvent}
                  onTouchStart={preventFocusEvent}
                  onClick={() => onModifierTap('alt')}
                >
                  <span>Alt</span>
                  {modifiers.alt === 'once' ? (
                    <span className="term-keycap-once-dot" aria-hidden="true" />
                  ) : modifiers.alt === 'locked' ? (
                    <span className="term-vk-caps-bar" aria-hidden="true" />
                  ) : null}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={disabled}
                className="term-vk-key term-vk-key--w9"
                onPointerDown={preventFocusEvent}
                onMouseDown={preventFocusEvent}
                onTouchStart={preventFocusEvent}
                onClick={() => emitChar(layout === 'abc' ? ',' : '-')}
              >
                {layout === 'abc' ? ',' : '-'}
              </button>
            )}
            <button
              type="button"
              disabled={disabled}
              className="term-vk-key term-vk-key--space"
              aria-label={t(TERMINAL_INPUT_COPY.vkSpace)}
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onTouchStart={preventFocusEvent}
              onClick={() => emitChar(' ')}
            >
              space
            </button>
            <button
              type="button"
              disabled={disabled}
              className="term-vk-key term-vk-key--w9"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onTouchStart={preventFocusEvent}
              onClick={() => emitChar(layout === 'abc' ? '.' : '/')}
            >
              {layout === 'abc' ? '.' : '/'}
            </button>
          </>
        )}
        <button
          type="button"
          disabled={disabled}
          className="term-vk-key term-vk-key--accent term-vk-key--w16"
          aria-label={t(TERMINAL_INPUT_COPY.vkEnter)}
          onPointerDown={preventFocusEvent}
          onMouseDown={preventFocusEvent}
          onTouchStart={preventFocusEvent}
          onClick={() => {
            if (!disabled) onEnter()
          }}
        >
          <HelmxIcon name="corner-down-left" size={14} />
          <span className="term-vk-return-label">return</span>
        </button>
        {onClose && !embedded ? (
          <button
            type="button"
            className="term-vk-key term-vk-key--mod term-vk-key--w9"
            aria-label={t(TERMINAL_INPUT_COPY.vkClose)}
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={onClose}
          >
            <HelmxIcon name="chevron-down" size={15} />
          </button>
        ) : null}
      </div>
    </div>
  )
}
