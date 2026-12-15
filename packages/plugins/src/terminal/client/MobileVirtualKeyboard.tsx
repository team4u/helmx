/**
 * Self-drawn 4-layout mobile virtual keyboard (`abc` / `123` / `sym` / `fn`) with 3-state Shift,
 * Backspace hold-repeat + slide-off cancel, and strict non-focusing pointer events.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { HelmxIcon } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_INPUT_COPY, applyMobileModifiersToInput, hasActiveMobileModifier,
  type MobileModifierMode, type MobileModifierName, type MobileModifierState,
} from './keybindings.ts'
import { NO_FOCUS_EVENT_HANDLERS, preventFocusEvent } from './mobile-helpers.ts'

export type VirtualKeyboardLayout = 'abc' | '123' | 'sym' | 'fn'
export type VirtualKeyboardShiftState = 'off' | 'once' | 'locked'

export interface MobileVirtualKeyboardProps {
  disabled?: boolean
  modifiers?: MobileModifierState
  onModifierTap?: (mod: MobileModifierName) => void
  onConsumeModifiers?: () => void
  embedded?: boolean
  onInput: (sequence: string) => void
  onBackspace: () => void
  onEnter: () => void
  onClose?: () => void
  className?: string
}

interface PointerTracker { startX: number; startY: number; slotId: string; value: string; isChar: boolean; cancelled: boolean }
type FnKeyTuple = readonly [id: string, label: string, sequence: string]

const CHAR_ROWS: Record<Exclude<VirtualKeyboardLayout, 'fn'>, readonly (readonly string[])[]> = {
  abc: ['qwertyuiop'.split(''), 'asdfghjkl'.split(''), 'zxcvbnm'.split('')],
  '123': ['1234567890'.split(''), ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"'], ['.', ',', '?', '!', "'"]],
  sym: [['[', ']', '{', '}', '#', '%', '^', '*', '+', '='], ['_', '\\', '|', '~', '<', '>', '`', '$', '/', ':'], ['.', ',', '?', '!', "'"]],
}
const FN_ROWS: readonly (readonly FnKeyTuple[])[] = [
  [['f1', 'F1', '\x1bOP'], ['f2', 'F2', '\x1bOQ'], ['f3', 'F3', '\x1bOR'], ['f4', 'F4', '\x1bOS'], ['f5', 'F5', '\x1b[15~'], ['f6', 'F6', '\x1b[17~']],
  [['f7', 'F7', '\x1b[18~'], ['f8', 'F8', '\x1b[19~'], ['f9', 'F9', '\x1b[20~'], ['f10', 'F10', '\x1b[21~'], ['f11', 'F11', '\x1b[23~'], ['f12', 'F12', '\x1b[24~']],
  [['esc', 'ESC', '\x1b'], ['tab', 'TAB', '\t'], ['home', 'Home', '\x1b[H'], ['end', 'End', '\x1b[F'], ['pgup', 'PgUp', '\x1b[5~'], ['pgdn', 'PgDn', '\x1b[6~'], ['ins', 'Ins', '\x1b[2~'], ['del', 'Del', '\x1b[3~']],
]
const FN_ARROWS: readonly FnKeyTuple[] = [['arrow-left', '←', '\x1b[D'], ['arrow-down', '↓', '\x1b[B'], ['arrow-up', '↑', '\x1b[A'], ['arrow-right', '→', '\x1b[C']]
const SLIDE_CANCEL_PX = 20

export function MobileVirtualKeyboard({
  disabled = false, modifiers, onModifierTap, onConsumeModifiers, embedded = false,
  onInput, onBackspace, onEnter, onClose, className,
}: MobileVirtualKeyboardProps): ReactNode {
  const t = usePluginTranslator()
  const [layout, setLayout] = useState<VirtualKeyboardLayout>('abc')
  const [internalShift, setInternalShift] = useState<VirtualKeyboardShiftState>('off')
  const [pressedSlots, setPressedSlots] = useState<ReadonlySet<string>>(() => new Set())
  const [previewSlot, setPreviewSlot] = useState<string | null>(null)
  const [backspacePressed, setBackspacePressed] = useState(false)
  const shift: VirtualKeyboardShiftState = modifiers ? modifiers.shift : internalShift

  const trackersRef = useRef<Map<number, PointerTracker>>(new Map())
  const lastShiftTapRef = useRef(0)
  const lastPointerRef = useRef<{ slotId: string; at: number } | null>(null)
  const bsState = useRef<{ start: { pointerId: number; x: number; y: number; cancelled: boolean } | null; delay: ReturnType<typeof setTimeout> | null; interval: ReturnType<typeof setInterval> | null; onBackspace: () => void }>({
    start: null, delay: null, interval: null, onBackspace,
  })
  bsState.current.onBackspace = onBackspace

  const clearBs = useCallback((): void => {
    const b = bsState.current
    if (b.delay !== null) { clearTimeout(b.delay); b.delay = null }
    if (b.interval !== null) { clearInterval(b.interval); b.interval = null }
    b.start = null
    setBackspacePressed(false)
  }, [])

  useEffect(() => clearBs, [clearBs])
  useEffect(() => { if (disabled) clearBs() }, [disabled, clearBs])

  const releaseSlot = useCallback((slotId: string): void => {
    setPressedSlots((prev) => { if (!prev.has(slotId)) return prev; const n = new Set(prev); n.delete(slotId); return n })
    setPreviewSlot((c) => (c === slotId ? null : c))
  }, [])

  const emitChar = useCallback((ch: string): void => {
    if (disabled) return
    if (modifiers) {
      if (hasActiveMobileModifier(modifiers)) { onInput(applyMobileModifiersToInput(ch, modifiers)); onConsumeModifiers?.() }
      else onInput(ch)
      return
    }
    onInput(layout === 'abc' && shift !== 'off' ? ch.toUpperCase() : ch)
    if (shift === 'once') setInternalShift('off')
  }, [disabled, modifiers, layout, shift, onInput, onConsumeModifiers])

  const handleShiftPress = useCallback((): void => {
    if (disabled) return
    if (modifiers && onModifierTap) { onModifierTap('shift'); return }
    const now = Date.now(), elapsed = now - lastShiftTapRef.current
    lastShiftTapRef.current = now
    setInternalShift((p) => (p === 'off' ? 'once' : p === 'once' && elapsed <= 300 ? 'locked' : 'off'))
  }, [disabled, modifiers, onModifierTap])

  const modAria = (label: string, mode: MobileModifierMode): string =>
    mode === 'locked' ? (label === 'Ctrl' ? t(TERMINAL_INPUT_COPY.ctrlLocked) : `${label} ${t(TERMINAL_INPUT_COPY.modifierLockedSuffix)}`)
      : mode === 'once' ? `${label} ${t(TERMINAL_INPUT_COPY.modifierOnceSuffix)}` : label
  const modCls = (mode: MobileModifierMode): string =>
    mode === 'locked' ? ' term-vk-key--shift-locked' : mode === 'once' ? ' term-vk-key--shift-once' : ''
  const modInd = (mode: MobileModifierMode): ReactNode =>
    mode === 'once' ? <span className="term-keycap-once-dot" aria-hidden="true" />
      : mode === 'locked' ? <span className="term-vk-caps-bar" aria-hidden="true" /> : null
  const isRecentPtr = (slotId: string): boolean => Boolean(lastPointerRef.current?.slotId === slotId && Date.now() - lastPointerRef.current.at < 80)

  const onKeyDown = (e: PointerEvent<HTMLButtonElement>, slotId: string, value: string, isChar: boolean): void => {
    e.preventDefault()
    if (disabled) return
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* ignore */ }
    trackersRef.current.set(e.pointerId, { startX: e.clientX, startY: e.clientY, slotId, value, isChar, cancelled: false })
    setPressedSlots((p) => (p.has(slotId) ? p : new Set(p).add(slotId)))
    setPreviewSlot(slotId)
  }
  const onKeyMove = (e: PointerEvent<HTMLButtonElement>): void => {
    const tr = trackersRef.current.get(e.pointerId)
    if (tr && !tr.cancelled && (Math.abs(e.clientX - tr.startX) > SLIDE_CANCEL_PX || Math.abs(e.clientY - tr.startY) > SLIDE_CANCEL_PX)) {
      tr.cancelled = true; releaseSlot(tr.slotId)
    }
  }
  const onKeyUp = (e: PointerEvent<HTMLButtonElement>): void => {
    const tr = trackersRef.current.get(e.pointerId)
    trackersRef.current.delete(e.pointerId)
    if (tr) releaseSlot(tr.slotId)
    try { if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    if (!tr) return
    lastPointerRef.current = { slotId: tr.slotId, at: Date.now() }
    if (!tr.cancelled && !disabled) { if (tr.isChar) emitChar(tr.value); else onInput(tr.value) }
  }
  const onKeyCancel = (e: PointerEvent<HTMLButtonElement>): void => {
    const tr = trackersRef.current.get(e.pointerId)
    trackersRef.current.delete(e.pointerId)
    if (tr) { releaseSlot(tr.slotId); lastPointerRef.current = { slotId: tr.slotId, at: Date.now() } }
  }

  const onBsDown = (e: PointerEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    if (disabled) return
    clearBs()
    const b = bsState.current
    b.start = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, cancelled: false }
    setBackspacePressed(true); b.onBackspace()
    lastPointerRef.current = { slotId: 'vk-backspace', at: Date.now() }
    b.delay = setTimeout(() => {
      b.delay = null
      if (!b.start || b.start.cancelled) return
      b.onBackspace()
      b.interval = setInterval(() => { if (!b.start || b.start.cancelled) clearBs(); else b.onBackspace() }, 70)
    }, 350)
  }

  const renderCharBtn = (ch: string, r: number, c: number): ReactNode => {
    const display = layout === 'abc' && shift !== 'off' ? ch.toUpperCase() : ch
    const slotId = `vk-${layout}-${r}-${c}`, pressed = pressedSlots.has(slotId)
    return (
      <div key={slotId} className="term-vk-key-slot">
        {pressed && previewSlot === slotId ? <div className="term-vk-preview" aria-hidden="true">{display}</div> : null}
        <button
          type="button" disabled={disabled} className={`term-vk-key${pressed ? ' term-vk-key--pressed' : ''}`}
          onPointerDown={(e) => onKeyDown(e, slotId, ch, true)} onPointerMove={onKeyMove} onPointerUp={onKeyUp} onPointerCancel={onKeyCancel}
          onMouseDown={preventFocusEvent} onTouchStart={preventFocusEvent}
          onClick={() => { if (!disabled && !isRecentPtr(slotId)) emitChar(ch) }}
        >
          {display}
        </button>
      </div>
    )
  }

  return (
    <div className={`term-vk-root${embedded ? ' term-vk-root--embedded' : ''}${className ? ` ${className}` : ''}`} role="group" aria-label={t(TERMINAL_INPUT_COPY.vkLabel)} data-testid="terminal-virtual-keyboard" data-layout={layout} {...NO_FOCUS_EVENT_HANDLERS}>
      {layout === 'fn' ? FN_ROWS.map((row, r) => (
        <div key={r} className="term-vk-row">
          {row.map(([id, label, seq]) => {
            const slotId = `vk-fn-${id}`
            return (
              <button
                key={id} type="button" disabled={disabled} className={`term-vk-key term-vk-key--fn${pressedSlots.has(slotId) ? ' term-vk-key--pressed' : ''}`}
                onPointerDown={(e) => onKeyDown(e, slotId, seq, false)} onPointerMove={onKeyMove} onPointerUp={onKeyUp} onPointerCancel={onKeyCancel}
                onMouseDown={preventFocusEvent} onTouchStart={preventFocusEvent}
                onClick={() => { if (!disabled && !isRecentPtr(slotId)) onInput(seq) }}
              >
                {label}
              </button>
            )
          })}
        </div>
      )) : (
        <>
          <div className="term-vk-row">{CHAR_ROWS[layout][0]!.map((ch, i) => renderCharBtn(ch, 0, i))}</div>
          <div className={`term-vk-row${layout === 'abc' ? ' term-vk-row--indent' : ''}`}>{CHAR_ROWS[layout][1]!.map((ch, i) => renderCharBtn(ch, 1, i))}</div>
          <div className="term-vk-row">
            {layout === 'abc' ? (
              <button type="button" disabled={disabled} className={`term-vk-key term-vk-key--mod term-vk-key--side-abc${modCls(shift)}`} aria-label={t(TERMINAL_INPUT_COPY.vkShift)} aria-pressed={shift !== 'off'} data-shift-state={shift} data-testid="vk-shift-key" {...NO_FOCUS_EVENT_HANDLERS} onClick={handleShiftPress}>
                <HelmxIcon name="arrow-up" size={16} />{modInd(shift)}
              </button>
            ) : (
              <button type="button" disabled={disabled} className="term-vk-key term-vk-key--mod term-vk-key--side-sym" data-testid="vk-sym-toggle" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => setLayout(layout === '123' ? 'sym' : '123')}>
                {layout === '123' ? '#+=' : '123'}
              </button>
            )}
            {CHAR_ROWS[layout][2]!.map((ch, i) => renderCharBtn(ch, 2, i))}
            <button
              type="button" disabled={disabled}
              className={`term-vk-key term-vk-key--mod ${layout === 'abc' ? 'term-vk-key--side-abc' : 'term-vk-key--side-sym'}${backspacePressed ? ' term-vk-key--pressed' : ''}`}
              aria-label={t(TERMINAL_INPUT_COPY.vkBackspace)} data-testid="vk-backspace-key"
              onPointerDown={onBsDown}
              onPointerMove={(e) => { const s = bsState.current.start; if (s && s.pointerId === e.pointerId && !s.cancelled && (Math.abs(e.clientX - s.x) > SLIDE_CANCEL_PX || Math.abs(e.clientY - s.y) > SLIDE_CANCEL_PX)) { s.cancelled = true; clearBs() } }}
              onPointerUp={clearBs} onPointerCancel={clearBs} onPointerLeave={clearBs} onMouseDown={preventFocusEvent} onTouchStart={preventFocusEvent}
              onClick={() => { if (!disabled && !isRecentPtr('vk-backspace')) bsState.current.onBackspace() }}
            >
              <HelmxIcon name="delete" size={16} />
            </button>
          </div>
        </>
      )}

      <div className="term-vk-row">
        <button type="button" disabled={disabled} className="term-vk-key term-vk-key--mod term-vk-key--w13" data-testid="vk-layout-toggle" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => setLayout((p) => (p === 'abc' ? '123' : 'abc'))}>
          {layout === 'abc' ? '123' : 'ABC'}
        </button>
        {!embedded ? (
          <button type="button" disabled={disabled} className={`term-vk-key term-vk-key--mod term-vk-key--w11${layout === 'fn' ? ' term-vk-key--active' : ''}`} aria-pressed={layout === 'fn'} data-testid="vk-fn-toggle" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => setLayout((p) => (p === 'fn' ? 'abc' : 'fn'))}>FN</button>
        ) : null}
        {layout === 'fn' ? (
          <div className="term-vk-arrow-group" data-testid="vk-fn-arrows">
            {FN_ARROWS.map(([id, label, seq]) => (
              <button key={id} type="button" disabled={disabled} className="term-vk-key" aria-label={label} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => { if (!disabled) onInput(seq) }}>{label}</button>
            ))}
          </div>
        ) : (
          <>
            {modifiers && onModifierTap ? (
              ([['ctrl', 'Ctrl', 'term-vk-key--w12', 'vk-ctrl-key'], ['alt', 'Alt', 'term-vk-key--w11', 'vk-alt-key']] as const).map(([mod, label, w, tid]) => {
                const mode = modifiers[mod]
                return (
                  <button key={mod} type="button" disabled={disabled} className={`term-vk-key term-vk-key--mod ${w}${modCls(mode)}`} aria-label={modAria(label, mode)} aria-pressed={mode !== 'off'} data-modifier-mode={mode} data-testid={tid} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => onModifierTap(mod)}>
                    <span>{label}</span>{modInd(mode)}
                  </button>
                )
              })
            ) : (
              <button type="button" disabled={disabled} className="term-vk-key term-vk-key--w9" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => emitChar(layout === 'abc' ? ',' : '-')}>{layout === 'abc' ? ',' : '-'}</button>
            )}
            <button type="button" disabled={disabled} className="term-vk-key term-vk-key--space" aria-label={t(TERMINAL_INPUT_COPY.vkSpace)} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => emitChar(' ')}>space</button>
            <button type="button" disabled={disabled} className="term-vk-key term-vk-key--w9" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => emitChar(layout === 'abc' ? '.' : '/')}>{layout === 'abc' ? '.' : '/'}</button>
          </>
        )}
        <button type="button" disabled={disabled} className="term-vk-key term-vk-key--accent term-vk-key--w16" aria-label={t(TERMINAL_INPUT_COPY.vkEnter)} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => { if (!disabled) onEnter() }}>
          <HelmxIcon name="corner-down-left" size={14} /><span className="term-vk-return-label">return</span>
        </button>
        {onClose && !embedded ? (
          <button type="button" className="term-vk-key term-vk-key--mod term-vk-key--w9" aria-label={t(TERMINAL_INPUT_COPY.vkClose)} {...NO_FOCUS_EVENT_HANDLERS} onClick={onClose}>
            <HelmxIcon name="chevron-down" size={15} />
          </button>
        ) : null}
      </div>
    </div>
  )
}
