/**
 * Optional built-in virtual keyboard for mobile terminals (`MobileVirtualKeyboard`).
 * Avoids OS IME auto-capitalization, predictive-text swallowing, and missing terminal keys.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { HelmxIcon } from '@helmx/ui'
import { applyCtrlModifier } from './mobile-helpers.ts'

type KeyboardLayer = 'letters' | 'numbers' | 'symbols' | 'fn'
type ShiftMode = 'lower' | 'upper' | 'caps'

export interface MobileVirtualKeyboardProps {
  disabled?: boolean
  ctrlActive?: boolean
  onInput: (sequence: string) => void
  onBackspace: () => void
  onEnter: () => void
  onConsumeCtrl?: () => void
  onClose?: () => void
}

const CHAR_ROWS: Record<Exclude<KeyboardLayer, 'fn'>, readonly (readonly string[])[]> = {
  letters: [
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
  ],
  numbers: [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"'],
    ['.', ',', '?', '!', "'"],
  ],
  symbols: [
    ['[', ']', '{', '}', '#', '%', '^', '*', '+', '='],
    ['_', '\\', '|', '~', '<', '>', '`', '$', '/', ':'],
    ['.', ',', '?', '!', "'"],
  ],
}

interface FnKeyItem {
  id: string
  label: string
  sequence: string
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
    { id: 'home', label: 'Home', sequence: '\x1b[H' },
    { id: 'end', label: 'End', sequence: '\x1b[F' },
    { id: 'pgup', label: 'PgUp', sequence: '\x1b[5~' },
    { id: 'pgdn', label: 'PgDn', sequence: '\x1b[6~' },
    { id: 'ins', label: 'Ins', sequence: '\x1b[2~' },
    { id: 'del', label: 'Del', sequence: '\x1b[3~' },
  ],
]

const BACKSPACE_REPEAT_DELAY_MS = 350
const BACKSPACE_REPEAT_INTERVAL_MS = 75

export function MobileVirtualKeyboard({
  disabled = false,
  ctrlActive = false,
  onInput,
  onBackspace,
  onEnter,
  onConsumeCtrl,
  onClose,
}: MobileVirtualKeyboardProps): ReactNode {
  const [layer, setLayer] = useState<KeyboardLayer>('letters')
  const [shift, setShift] = useState<ShiftMode>('lower')
  const delayRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const clearBackspaceTimers = useCallback((): void => {
    if (delayRef.current !== null) {
      clearTimeout(delayRef.current)
      delayRef.current = null
    }
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current)
      intervalRef.current = null
    }
  }, [])

  useEffect(() => clearBackspaceTimers, [clearBackspaceTimers])

  useEffect(() => {
    if (disabled) clearBackspaceTimers()
  }, [disabled, clearBackspaceTimers])

  const emitChar = useCallback(
    (ch: string): void => {
      if (disabled) return
      const resolved =
        layer === 'letters' && shift !== 'lower' ? ch.toUpperCase() : ch
      const finalSeq = ctrlActive ? applyCtrlModifier(resolved) : resolved
      onInput(finalSeq)
      if (ctrlActive) onConsumeCtrl?.()
      if (shift === 'upper') setShift('lower')
    },
    [disabled, layer, shift, ctrlActive, onInput, onConsumeCtrl],
  )

  const handleShiftPress = (): void => {
    if (disabled) return
    setShift((prev) => (prev === 'lower' ? 'upper' : prev === 'upper' ? 'caps' : 'lower'))
  }

  const handleBackspaceDown = (): void => {
    if (disabled) return
    onBackspace()
    clearBackspaceTimers()
    delayRef.current = setTimeout(() => {
      intervalRef.current = setInterval(() => {
        onBackspace()
      }, BACKSPACE_REPEAT_INTERVAL_MS)
    }, BACKSPACE_REPEAT_DELAY_MS)
  }

  const renderCharRows = (charLayer: Exclude<KeyboardLayer, 'fn'>): ReactNode => {
    const rows = CHAR_ROWS[charLayer]
    return (
      <>
        <div className="term-vk-row">
          {rows[0]!.map((ch) => {
            const display = charLayer === 'letters' && shift !== 'lower' ? ch.toUpperCase() : ch
            return (
              <button
                key={ch}
                type="button"
                disabled={disabled}
                className="term-vk-key"
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => emitChar(ch)}
              >
                {display}
              </button>
            )
          })}
        </div>
        <div className="term-vk-row term-vk-row--indent">
          {rows[1]!.map((ch) => {
            const display = charLayer === 'letters' && shift !== 'lower' ? ch.toUpperCase() : ch
            return (
              <button
                key={ch}
                type="button"
                disabled={disabled}
                className="term-vk-key"
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => emitChar(ch)}
              >
                {display}
              </button>
            )
          })}
        </div>
        <div className="term-vk-row">
          {charLayer === 'letters' ? (
            <button
              type="button"
              disabled={disabled}
              className={`term-vk-key term-vk-key--wide${shift !== 'lower' ? ' term-vk-key--active' : ''}`}
              aria-label="Shift"
              aria-pressed={shift !== 'lower'}
              onPointerDown={(e) => e.preventDefault()}
              onClick={handleShiftPress}
            >
              <HelmxIcon name="arrow-up" size={14} />
              {shift === 'caps' ? <span className="term-vk-caps-dot" /> : null}
            </button>
          ) : (
            <button
              type="button"
              disabled={disabled}
              className="term-vk-key term-vk-key--wide"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => setLayer(charLayer === 'numbers' ? 'symbols' : 'numbers')}
            >
              {charLayer === 'numbers' ? '#+=' : '123'}
            </button>
          )}
          {rows[2]!.map((ch) => {
            const display = charLayer === 'letters' && shift !== 'lower' ? ch.toUpperCase() : ch
            return (
              <button
                key={ch}
                type="button"
                disabled={disabled}
                className="term-vk-key"
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => emitChar(ch)}
              >
                {display}
              </button>
            )
          })}
          <button
            type="button"
            disabled={disabled}
            className="term-vk-key term-vk-key--wide"
            aria-label="Backspace"
            onPointerDown={(e) => {
              e.preventDefault()
              handleBackspaceDown()
            }}
            onPointerUp={clearBackspaceTimers}
            onPointerCancel={clearBackspaceTimers}
            onPointerLeave={clearBackspaceTimers}
          >
            <HelmxIcon name="arrow-left" size={14} />
          </button>
        </div>
      </>
    )
  }

  return (
    <div
      className="term-vk-root"
      role="group"
      aria-label="Virtual Keyboard"
      data-testid="terminal-virtual-keyboard"
    >
      {layer === 'fn' ? (
        <>
          {FN_ROWS.map((row, idx) => (
            <div key={idx} className="term-vk-row">
              {row.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={disabled}
                  className="term-vk-key term-vk-key--fn"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => onInput(item.sequence)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </>
      ) : (
        renderCharRows(layer)
      )}

      <div className="term-vk-row">
        <button
          type="button"
          disabled={disabled}
          className="term-vk-key term-vk-key--wide"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => setLayer((prev) => (prev === 'letters' ? 'numbers' : 'letters'))}
        >
          {layer === 'letters' ? '123' : 'ABC'}
        </button>
        <button
          type="button"
          disabled={disabled}
          className={`term-vk-key term-vk-key--mod${layer === 'fn' ? ' term-vk-key--active' : ''}`}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => setLayer((prev) => (prev === 'fn' ? 'letters' : 'fn'))}
        >
          Fn
        </button>
        <button
          type="button"
          disabled={disabled}
          className="term-vk-key term-vk-key--space"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => emitChar(' ')}
        >
          Space
        </button>
        <button
          type="button"
          disabled={disabled}
          className="term-vk-key term-vk-key--wide term-vk-key--accent"
          aria-label="Enter"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            if (!disabled) onEnter()
          }}
        >
          <HelmxIcon name="corner-down-right" size={14} />
        </button>
        {onClose ? (
          <button
            type="button"
            className="term-vk-key term-vk-key--mod"
            aria-label="Hide virtual keyboard"
            onPointerDown={(e) => e.preventDefault()}
            onClick={onClose}
          >
            <HelmxIcon name="chevron-down" size={14} />
          </button>
        ) : null}
      </div>
    </div>
  )
}
