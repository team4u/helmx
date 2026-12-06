/**
 * Precision 7x2 Mobile Terminal Keybar, Composer-grade `SendBox` host, and built-in
 * `MobileVirtualKeyboard` coordinator (`MobileControls`):
 * - Desktop (`> 860px` & fine pointer) hides automatically unless explicitly opted-in via
 *   `visibility="show"` from the `...` menu; mobile (`<= 860px` or coarse pointer) shows by default;
 * - Precision 7-column x 2-row equal-width CSS Grid (`data-expanded="true"` default, persisted via
 *   `usePersistedState('mobile-toolbar-expanded', true, { tier: 'local' })`) with compact right-edge
 *   collapse/expand toggle (collapsed -> single-row horizontal scroll strip);
 * - Row 1: `Esc` | `Tab` | `S-Tab` | `Ctrl` (single-tap `once`, double-tap <= 350ms `locked`) |
 *   `^C` | `y+↵` (`y` + 40ms + `\r`) | `[Keyboard]` (`icon="keyboard"`);
 * - Row 2: `←` | `↓` | `↑` | `→` (350ms/75ms press-hold repeat) | `↵` | `[SendBox]` | `[Select]`;
 * - Strict 3-level mutual exclusion (`'none' | 'sendbox' | 'virtual-keyboard'`) with hard
 *   `.xterm-helper-textarea` lock via `syncXtermTextareaMobileLock` whenever SendBox or virtual
 *   keyboard is open;
 * - Generous bottom safe-area breathing room for iOS Home Indicator / Android gesture bar.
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
import { HelmxIcon, usePersistedState } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  parsePersistedBoolean,
  type KeybarVisibilityOverride,
} from './types.ts'
import {
  CTRL_DOUBLE_TAP_MS,
  DEFAULT_SENDBOX_SUBMIT_DELAY_MS,
  TERMINAL_INPUT_COPY,
  parseMobileBottomPanel,
  syncXtermTextareaMobileLock,
  type CtrlModifierMode,
  type MobileBottomPanel,
  type XtermSendBoxTarget,
} from './keybindings.ts'
import { MobileVirtualKeyboard } from './MobileVirtualKeyboard.tsx'
import { SendBox } from './SendBox.tsx'

export interface MobileControlsProps {
  disabled?: boolean
  /** Responsive visibility override (`auto` hides on fine-pointer desktop, `show` forces visible, `hide` hides). */
  visibility?: KeybarVisibilityOverride
  onSendSequence: (sequence: string) => void
  onOpenSelectMode?: () => void
  /** Optional externally synced 3-state Ctrl mode (`off` | `once` | `locked`). */
  ctrlMode?: CtrlModifierMode
  onCtrlModeChange?: (next: CtrlModifierMode) => void
  /** Active terminal ID for SendBox `@` workspace file completion. */
  terminalId?: string
  /** Accessor to the live xterm instance for mobile textarea hard-lock & bracketed paste detection. */
  getXterm?: () => XtermSendBoxTarget | null
  /** Notifies viewport when the virtual keyboard bottom panel opens/closes (drives fit freeze & stage lock). */
  onPanelOpenChange?: (locked: boolean) => void
  /** Notifies viewport of active mobile bottom panel transitions (`none` | `sendbox` | `virtual-keyboard`). */
  onActivePanelChange?: (panel: MobileBottomPanel) => void
}

const REPEAT_DELAY_MS = 350
const REPEAT_INTERVAL_MS = 75
const REPEAT_CANCEL_PX = 12

function preventFocusEvent(
  e: PointerEvent<HTMLElement> | MouseEvent<HTMLElement> | TouchEvent<HTMLElement>,
): void {
  if ('cancelable' in e && e.cancelable === false) return
  e.preventDefault()
}

export function MobileControls({
  disabled = false,
  visibility = 'auto',
  onSendSequence,
  onOpenSelectMode,
  ctrlMode: ctrlModeProp,
  onCtrlModeChange,
  terminalId,
  getXterm,
  onPanelOpenChange,
  onActivePanelChange,
}: MobileControlsProps): ReactNode {
  const t = usePluginTranslator()

  // Strictly device-local per-tab bottom panel state (`none` | `sendbox` | `virtual-keyboard`).
  const [activePanel, setActivePanel] = usePersistedState<MobileBottomPanel>(
    'mobile-bottom-panel',
    'none',
    {
      tier: 'session',
      parse: parseMobileBottomPanel,
    },
  )

  // Expanded 7x2 grid by default; user can collapse to a compact 1-row horizontal strip.
  const [toolbarExpanded, setToolbarExpanded] = usePersistedState<boolean>(
    'mobile-toolbar-expanded',
    true,
    {
      tier: 'local',
      parse: parsePersistedBoolean,
    },
  )

  const [internalCtrlMode, setInternalCtrlMode] = useState<CtrlModifierMode>('off')
  const ctrlMode = ctrlModeProp ?? internalCtrlMode
  const setCtrlMode = useCallback(
    (next: CtrlModifierMode): void => {
      if (onCtrlModeChange) onCtrlModeChange(next)
      else setInternalCtrlMode(next)
    },
    [onCtrlModeChange],
  )

  const sendSequenceRef = useRef(onSendSequence)
  sendSequenceRef.current = onSendSequence
  const getXtermRef = useRef(getXterm)
  getXtermRef.current = getXterm
  const onPanelOpenChangeRef = useRef(onPanelOpenChange)
  onPanelOpenChangeRef.current = onPanelOpenChange
  const onActivePanelChangeRef = useRef(onActivePanelChange)
  onActivePanelChangeRef.current = onActivePanelChange
  const wasXtermLockedRef = useRef(false)
  const wasVkOpenRef = useRef(false)
  const lastCtrlTapAtRef = useRef(0)
  const yesEnterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearYesEnterTimer = useCallback((): void => {
    if (yesEnterTimerRef.current !== null) {
      clearTimeout(yesEnterTimerRef.current)
      yesEnterTimerRef.current = null
    }
  }, [])

  useEffect(() => clearYesEnterTimer, [clearYesEnterTimer])
  useEffect(() => {
    if (disabled) clearYesEnterTimer()
  }, [disabled, clearYesEnterTimer])

  const effectivePanel: MobileBottomPanel = visibility === 'hide' ? 'none' : activePanel
  // Hard-lock `.xterm-helper-textarea` whenever built-in virtual keyboard OR mobile SendBox is open
  // so tapping the terminal canvas NEVER wakes the OS native keyboard.
  const shouldLockXterm =
    effectivePanel === 'virtual-keyboard' || effectivePanel === 'sendbox'
  const isVirtualKeyboardOpen = effectivePanel === 'virtual-keyboard'

  useEffect(() => {
    const term = getXtermRef.current?.() ?? null
    syncXtermTextareaMobileLock(term, shouldLockXterm)
    wasXtermLockedRef.current = shouldLockXterm
  }, [shouldLockXterm])

  useEffect(() => {
    if (isVirtualKeyboardOpen !== wasVkOpenRef.current) {
      wasVkOpenRef.current = isVirtualKeyboardOpen
      onPanelOpenChangeRef.current?.(isVirtualKeyboardOpen)
    }
  }, [isVirtualKeyboardOpen])

  useEffect(() => {
    onActivePanelChangeRef.current?.(effectivePanel)
  }, [effectivePanel])

  useEffect(() => {
    return () => {
      onActivePanelChangeRef.current?.('none')
      if (wasXtermLockedRef.current) {
        wasXtermLockedRef.current = false
        const term = getXtermRef.current?.() ?? null
        syncXtermTextareaMobileLock(term, false)
      }
      if (wasVkOpenRef.current) {
        wasVkOpenRef.current = false
        onPanelOpenChangeRef.current?.(false)
      }
    }
  }, [])

  // Press-hold auto-repeat for arrow keys (350ms delay, 75ms interval, >12px slide cancel).
  const repeatDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const repeatStartRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const didRepeatRef = useRef(false)

  const stopRepeat = useCallback((): void => {
    if (repeatDelayRef.current !== null) {
      clearTimeout(repeatDelayRef.current)
      repeatDelayRef.current = null
    }
    if (repeatIntervalRef.current !== null) {
      clearInterval(repeatIntervalRef.current)
      repeatIntervalRef.current = null
    }
    repeatStartRef.current = null
  }, [])

  useEffect(() => stopRepeat, [stopRepeat])
  useEffect(() => {
    if (disabled) stopRepeat()
  }, [disabled, stopRepeat])

  const startArrowRepeat = (e: PointerEvent<HTMLButtonElement>, sequence: string): void => {
    e.preventDefault()
    if (disabled) return
    stopRepeat()
    didRepeatRef.current = false
    repeatStartRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY }
    repeatDelayRef.current = setTimeout(() => {
      repeatDelayRef.current = null
      if (!repeatStartRef.current) return
      didRepeatRef.current = true
      sendSequenceRef.current(sequence)
      repeatIntervalRef.current = setInterval(() => {
        sendSequenceRef.current(sequence)
      }, REPEAT_INTERVAL_MS)
    }, REPEAT_DELAY_MS)
  }

  const handleArrowPointerMove = (e: PointerEvent<HTMLButtonElement>): void => {
    const start = repeatStartRef.current
    if (!start || start.pointerId !== e.pointerId) return
    if (
      Math.abs(e.clientX - start.x) > REPEAT_CANCEL_PX ||
      Math.abs(e.clientY - start.y) > REPEAT_CANCEL_PX
    ) {
      stopRepeat()
    }
  }

  const triggerArrowClick = (sequence: string): void => {
    if (disabled) return
    if (didRepeatRef.current) {
      didRepeatRef.current = false
      return
    }
    onSendSequence(sequence)
  }

  const handleCtrlClick = (): void => {
    if (disabled) return
    const now = Date.now()
    const elapsed = now - lastCtrlTapAtRef.current
    lastCtrlTapAtRef.current = now

    if (ctrlMode === 'off') {
      setCtrlMode('once')
    } else if (ctrlMode === 'once') {
      setCtrlMode(elapsed <= CTRL_DOUBLE_TAP_MS ? 'locked' : 'off')
    } else {
      setCtrlMode('off')
    }
  }

  const handleYesEnterClick = (): void => {
    if (disabled) return
    clearYesEnterTimer()
    onSendSequence('y')
    yesEnterTimerRef.current = setTimeout(() => {
      yesEnterTimerRef.current = null
      sendSequenceRef.current('\r')
    }, DEFAULT_SENDBOX_SUBMIT_DELAY_MS)
  }

  const togglePanel = (target: Exclude<MobileBottomPanel, 'none'>): void => {
    setActivePanel((prev) => (prev === target ? 'none' : target))
  }

  if (visibility === 'hide') {
    return null
  }

  const vkOpen = activePanel === 'virtual-keyboard'
  const sendBoxOpen = activePanel === 'sendbox'

  return (
    <div
      className={`term-mobile-controls term-mobile-controls--${visibility}${vkOpen ? ' term-mobile-controls--vk-open' : ''}`}
      data-testid="terminal-mobile-controls"
      data-visibility={visibility}
      data-active-panel={activePanel}
      data-expanded={toolbarExpanded ? 'true' : 'false'}
    >
      {sendBoxOpen ? (
        <SendBox
          mode="mobile"
          terminalId={terminalId}
          disabled={disabled}
          getXterm={getXterm}
          onSendSequence={onSendSequence}
          onClose={() => setActivePanel('none')}
          autoFocus
        />
      ) : null}

      <div
        className="term-mobile-keybar"
        role="toolbar"
        tabIndex={-1}
        aria-label={t(TERMINAL_INPUT_COPY.keybarLabel)}
        onMouseDown={preventFocusEvent}
      >
        <div
          className={`term-mobile-keybar-keys ${toolbarExpanded ? 'term-mobile-keybar-keys--grid' : 'term-mobile-keybar-keys--scroll'}`}
          data-testid="terminal-mobile-keybar-keys"
        >
          {/* Row 1 (7 aligned cells): Esc | Tab | S-Tab | Ctrl | ^C | y+↵ | [Keyboard] */}
          <button
            type="button"
            disabled={disabled}
            className="term-keycap"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => {
              if (!disabled) onSendSequence('\x1b')
            }}
          >
            Esc
          </button>
          <button
            type="button"
            disabled={disabled}
            className="term-keycap"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => {
              if (!disabled) onSendSequence('\t')
            }}
          >
            Tab
          </button>
          <button
            type="button"
            disabled={disabled}
            className="term-keycap"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => {
              if (!disabled) onSendSequence('\x1b[Z')
            }}
          >
            S-Tab
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-pressed={ctrlMode !== 'off'}
            aria-label={ctrlMode === 'locked' ? t(TERMINAL_INPUT_COPY.ctrlLocked) : 'Ctrl'}
            data-ctrl-mode={ctrlMode}
            data-testid="terminal-keybar-ctrl"
            className={`term-keycap${ctrlMode === 'once' ? ' term-keycap--active' : ctrlMode === 'locked' ? ' term-keycap--locked' : ''}`}
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={handleCtrlClick}
          >
            <span>Ctrl</span>
            {ctrlMode === 'locked' ? <span className="term-keycap-lock-bar" aria-hidden="true" /> : null}
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label="Ctrl+C"
            className="term-keycap term-keycap--danger"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => {
              if (!disabled) {
                clearYesEnterTimer()
                onSendSequence('\x03')
              }
            }}
          >
            ^C
          </button>
          <button
            type="button"
            disabled={disabled}
            className="term-keycap"
            data-testid="terminal-keybar-yes-enter"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={handleYesEnterClick}
          >
            y+↵
          </button>
          <button
            type="button"
            className={`term-keycap term-keycap--icon${vkOpen ? ' term-keycap--active' : ''}`}
            aria-pressed={vkOpen}
            aria-label={t(TERMINAL_COPY.virtualKeyboard)}
            data-testid="terminal-keybar-vk-toggle"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => togglePanel('virtual-keyboard')}
          >
            <HelmxIcon name="keyboard" size={15} />
          </button>

          {/* Row 2 (7 aligned cells): ← | ↓ | ↑ | → | ↵ | [SendBox] | [Select] */}
          <button
            type="button"
            disabled={disabled}
            aria-label="Left"
            className="term-keycap"
            onPointerDown={(e) => startArrowRepeat(e, '\x1b[D')}
            onPointerMove={handleArrowPointerMove}
            onPointerUp={stopRepeat}
            onPointerCancel={stopRepeat}
            onPointerLeave={stopRepeat}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => triggerArrowClick('\x1b[D')}
          >
            ←
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label="Down"
            className="term-keycap"
            onPointerDown={(e) => startArrowRepeat(e, '\x1b[B')}
            onPointerMove={handleArrowPointerMove}
            onPointerUp={stopRepeat}
            onPointerCancel={stopRepeat}
            onPointerLeave={stopRepeat}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => triggerArrowClick('\x1b[B')}
          >
            ↓
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label="Up"
            className="term-keycap"
            onPointerDown={(e) => startArrowRepeat(e, '\x1b[A')}
            onPointerMove={handleArrowPointerMove}
            onPointerUp={stopRepeat}
            onPointerCancel={stopRepeat}
            onPointerLeave={stopRepeat}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => triggerArrowClick('\x1b[A')}
          >
            ↑
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label="Right"
            className="term-keycap"
            onPointerDown={(e) => startArrowRepeat(e, '\x1b[C')}
            onPointerMove={handleArrowPointerMove}
            onPointerUp={stopRepeat}
            onPointerCancel={stopRepeat}
            onPointerLeave={stopRepeat}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => triggerArrowClick('\x1b[C')}
          >
            →
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label={t(TERMINAL_INPUT_COPY.vkEnter)}
            className="term-keycap"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => {
              if (!disabled) onSendSequence('\r')
            }}
          >
            ↵
          </button>
          <button
            type="button"
            className={`term-keycap term-keycap--icon${sendBoxOpen ? ' term-keycap--active' : ''}`}
            aria-pressed={sendBoxOpen}
            aria-label={t(TERMINAL_INPUT_COPY.toggleSendBox)}
            data-testid="terminal-keybar-sendbox-toggle"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => togglePanel('sendbox')}
          >
            <HelmxIcon name="message-square" size={14} />
          </button>
          <button
            type="button"
            className="term-keycap term-keycap--icon"
            disabled={!onOpenSelectMode}
            aria-label={t(TERMINAL_COPY.selectText)}
            data-testid="terminal-keybar-select-btn"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => onOpenSelectMode?.()}
          >
            <HelmxIcon name="copy" size={14} />
          </button>
        </div>

        <button
          type="button"
          className="term-mobile-keybar-toggle"
          aria-expanded={toolbarExpanded}
          aria-label={
            toolbarExpanded
              ? t(TERMINAL_INPUT_COPY.keybarCollapse)
              : t(TERMINAL_INPUT_COPY.keybarExpand)
          }
          data-testid="terminal-keybar-collapse-toggle"
          onPointerDown={preventFocusEvent}
          onMouseDown={preventFocusEvent}
          onTouchStart={preventFocusEvent}
          onClick={() => setToolbarExpanded((prev) => !prev)}
        >
          <HelmxIcon name={toolbarExpanded ? 'chevron-down' : 'chevron-up'} size={14} />
        </button>
      </div>

      {vkOpen ? (
        <MobileVirtualKeyboard
          disabled={disabled}
          ctrlActive={ctrlMode !== 'off'}
          onInput={onSendSequence}
          onBackspace={() => onSendSequence('\x7f')}
          onEnter={() => onSendSequence('\r')}
          onConsumeCtrl={() => {
            if (ctrlMode === 'once') setCtrlMode('off')
          }}
          onClose={() => setActivePanel('none')}
        />
      ) : null}
    </div>
  )
}
