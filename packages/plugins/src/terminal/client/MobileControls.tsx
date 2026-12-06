/**
 * 4-level mutually exclusive mobile terminal input bar, Shortcut Deck, SendBox host,
 * and built-in Virtual Keyboard coordinator (`MobileControls`):
 * - Strict 4-level mutual exclusion (`'none' | 'sendbox' | 'virtual-keyboard' | 'shortcut-deck'`)
 *   persisted device-locally in session tier (`usePersistedState(..., { tier: 'session' })`);
 * - Hard-locks xterm's `.xterm-helper-textarea` via `syncXtermTextareaMobileLock` whenever
 *   `'virtual-keyboard'` or `'shortcut-deck'` is open so the phone's OS keyboard NEVER fights;
 * - Server-synced keybindings & mobile toolbar layout read exclusively from Hub durable doc
 *   `usePluginDoc('preferences')` (zero local `mobile-quick-keys` storage);
 * - Multi-step macro execution via abortable `createKeybindingRunner` (aborts on Esc/Ctrl+C/unmount).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type TouchEvent,
} from 'react'
import { Button, EmptyState, HelmxIcon, IconButton, Kbd, usePersistedState } from '@helmx/ui'
import { usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import { TERMINAL_COPY } from './types.ts'
import {
  TERMINAL_INPUT_COPY,
  TERMINAL_PREFERENCES_DOC,
  createKeybindingRunner,
  formatKeybindingStepsSummary,
  parseMobileBottomPanel,
  parsePreferencesDoc,
  resolveMobileToolbarItem,
  syncXtermTextareaMobileLock,
  type KeybindingRunner,
  type MobileBottomPanel,
  type ResolvedMobileToolbarItem,
  type TerminalKeybinding,
  type XtermSendBoxTarget,
} from './keybindings.ts'
import { MobileVirtualKeyboard } from './MobileVirtualKeyboard.tsx'
import { SendBox } from './SendBox.tsx'
import { KeybindingManagerDrawer, MobileToolbarManagerDrawer } from './ShortcutDrawers.tsx'

export interface MobileControlsProps {
  disabled?: boolean
  onSendSequence: (sequence: string) => void
  onScrollBottom?: () => void
  onOpenSelectMode?: () => void
  /** Optional externally synced Ctrl latch state. */
  ctrlLatched?: boolean
  onCtrlLatchedChange?: (next: boolean) => void
  /** Active terminal ID for SendBox `@` workspace file completion. */
  terminalId?: string
  /** Accessor to the live xterm instance for mobile textarea hard-lock & bracketed paste detection. */
  getXterm?: () => XtermSendBoxTarget | null
  /** Notifies viewport when a non-OS bottom panel locks/unlocks xterm textarea & fit freeze. */
  onPanelOpenChange?: (locked: boolean) => void
  /** Optional external drawer triggers; falls back to built-in `<DetailDrawer>` managers if omitted. */
  onOpenShortcutManager?: () => void
  onOpenToolbarManager?: () => void
  /** Render fallback drawers inline (SSR / Happy-DOM tests). */
  inlineDrawer?: boolean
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

interface MobileShortcutDeckProps {
  keybindings: readonly TerminalKeybinding[]
  disabled: boolean
  runningId: string | null
  onRunKeybinding: (binding: TerminalKeybinding) => void
  onManage: () => void
  onClose: () => void
}

function MobileShortcutDeck({
  keybindings,
  disabled,
  runningId,
  onRunKeybinding,
  onManage,
  onClose,
}: MobileShortcutDeckProps): ReactNode {
  const t = usePluginTranslator()

  return (
    <div
      className="term-shortcut-deck"
      role="region"
      aria-label={t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}
      data-testid="terminal-shortcut-deck"
      onPointerDown={preventFocusEvent}
      onMouseDown={preventFocusEvent}
      onTouchStart={preventFocusEvent}
    >
      <div className="term-shortcut-deck-header">
        <div className="term-shortcut-deck-title">
          <HelmxIcon name="zap" size={14} />
          <span>{t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}</span>
          <span className="term-shortcut-deck-count">({keybindings.length})</span>
        </div>
        <div className="term-shortcut-deck-actions">
          <Button
            variant="secondary"
            size="xs"
            icon="settings"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onClick={onManage}
          >
            {t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
          </Button>
          <IconButton
            variant="ghost"
            size="xs"
            icon="chevron-down"
            label={t(TERMINAL_INPUT_COPY.shortcutDeckClose)}
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onClick={onClose}
          />
        </div>
      </div>

      {keybindings.length === 0 ? (
        <EmptyState
          compact
          icon="zap"
          title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
          action={
            <Button variant="secondary" size="xs" onClick={onManage}>
              {t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
            </Button>
          }
        />
      ) : (
        <div className="term-shortcut-deck-grid">
          {keybindings.map((kb) => {
            const isRunning = runningId === kb.id
            const summary = formatKeybindingStepsSummary(kb.steps)
            return (
              <button
                key={kb.id}
                type="button"
                disabled={disabled}
                className={`term-shortcut-deck-item${isRunning ? ' term-shortcut-deck-item--running' : ''}`}
                onPointerDown={preventFocusEvent}
                onMouseDown={preventFocusEvent}
                onTouchStart={preventFocusEvent}
                onClick={() => onRunKeybinding(kb)}
              >
                <span className="term-shortcut-deck-item-label">{kb.label}</span>
                {isRunning ? (
                  <HelmxIcon name="loader" size={12} className="term-shortcut-running-spin" />
                ) : summary !== '' && summary !== kb.label ? (
                  <Kbd size="sm">{summary}</Kbd>
                ) : null}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function MobileControls({
  disabled = false,
  onSendSequence,
  onScrollBottom,
  onOpenSelectMode,
  ctrlLatched: ctrlLatchedProp,
  onCtrlLatchedChange,
  terminalId,
  getXterm,
  onPanelOpenChange,
  onOpenShortcutManager,
  onOpenToolbarManager,
  inlineDrawer,
}: MobileControlsProps): ReactNode {
  const t = usePluginTranslator()
  const rawPrefs = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  const prefs = useMemo(() => parsePreferencesDoc(rawPrefs), [rawPrefs])

  // Strictly device-local per-tab bottom panel state (NEVER synced to server preferences).
  const [activePanel, setActivePanel] = usePersistedState<MobileBottomPanel>(
    'mobile-bottom-panel',
    'none',
    {
      tier: 'session',
      parse: parseMobileBottomPanel,
    },
  )

  const [internalCtrl, setInternalCtrl] = useState(false)
  const ctrlLatched = ctrlLatchedProp ?? internalCtrl
  const setCtrlLatched = useCallback(
    (next: boolean): void => {
      if (onCtrlLatchedChange) onCtrlLatchedChange(next)
      else setInternalCtrl(next)
    },
    [onCtrlLatchedChange],
  )

  const [runningMacroId, setRunningMacroId] = useState<string | null>(null)
  const [fallbackShortcutDrawerOpen, setFallbackShortcutDrawerOpen] = useState(false)
  const [fallbackToolbarDrawerOpen, setFallbackToolbarDrawerOpen] = useState(false)

  const sendSequenceRef = useRef(onSendSequence)
  sendSequenceRef.current = onSendSequence
  const getXtermRef = useRef(getXterm)
  getXtermRef.current = getXterm
  const onPanelOpenChangeRef = useRef(onPanelOpenChange)
  onPanelOpenChangeRef.current = onPanelOpenChange
  const wasLockedRef = useRef(false)

  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (runnerRef.current === null) {
    runnerRef.current = createKeybindingRunner((seq) => sendSequenceRef.current(seq), {
      onStateChange: (active) => setRunningMacroId(active),
    })
  }

  useEffect(() => {
    const runner = runnerRef.current
    return () => {
      runner?.cancel()
    }
  }, [])

  useEffect(() => {
    if (disabled) runnerRef.current?.cancel()
  }, [disabled])

  // Hard-lock `.xterm-helper-textarea` while virtual-keyboard or shortcut-deck is active.
  const shouldLockXterm = activePanel === 'virtual-keyboard' || activePanel === 'shortcut-deck'
  useEffect(() => {
    const term = getXtermRef.current?.() ?? null
    syncXtermTextareaMobileLock(term, shouldLockXterm)
    if (shouldLockXterm !== wasLockedRef.current) {
      wasLockedRef.current = shouldLockXterm
      onPanelOpenChangeRef.current?.(shouldLockXterm)
    }
  }, [shouldLockXterm])

  useEffect(() => {
    return () => {
      if (wasLockedRef.current) {
        wasLockedRef.current = false
        const term = getXtermRef.current?.() ?? null
        syncXtermTextareaMobileLock(term, false)
        onPanelOpenChangeRef.current?.(false)
      }
    }
  }, [])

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

  const resolvedToolbarItems = useMemo(() => {
    const items: ResolvedMobileToolbarItem[] = []
    for (const id of prefs.mobileToolbarIds) {
      const resolved = resolveMobileToolbarItem(id, prefs.keybindings)
      if (resolved) items.push(resolved)
    }
    return items
  }, [prefs.mobileToolbarIds, prefs.keybindings])

  const runKeybinding = useCallback(
    (binding: TerminalKeybinding): void => {
      if (disabled) return
      const runner = runnerRef.current
      if (!runner) return
      if (runner.activeId() === binding.id) {
        runner.cancel()
        return
      }
      void runner.run(binding)
    },
    [disabled],
  )

  const triggerToolbarItem = useCallback(
    (item: ResolvedMobileToolbarItem): void => {
      if (disabled) return
      if (didRepeatRef.current) {
        didRepeatRef.current = false
        return
      }
      if (item.modifier === 'ctrl') {
        setCtrlLatched(!ctrlLatched)
        return
      }
      if (item.kind === 'keybinding' && item.keybinding) {
        runKeybinding(item.keybinding)
        return
      }
      if (item.sequence && item.sequence.length > 0) {
        if (item.sequence === '\x1b' || item.sequence === '\x03') {
          runnerRef.current?.cancel()
        }
        onSendSequence(item.sequence)
      }
    },
    [disabled, ctrlLatched, setCtrlLatched, runKeybinding, onSendSequence],
  )

  const handleKeyPointerDown = (
    e: PointerEvent<HTMLButtonElement>,
    item: ResolvedMobileToolbarItem,
  ): void => {
    e.preventDefault()
    if (disabled || !item.repeatable || !item.sequence) return
    stopRepeat()
    didRepeatRef.current = false
    repeatStartRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY }
    const seq = item.sequence
    repeatDelayRef.current = setTimeout(() => {
      repeatDelayRef.current = null
      if (!repeatStartRef.current) return
      didRepeatRef.current = true
      onSendSequence(seq)
      repeatIntervalRef.current = setInterval(() => {
        onSendSequence(seq)
      }, REPEAT_INTERVAL_MS)
    }, REPEAT_DELAY_MS)
  }

  const handleKeyPointerMove = (e: PointerEvent<HTMLButtonElement>): void => {
    const start = repeatStartRef.current
    if (!start || start.pointerId !== e.pointerId) return
    if (
      Math.abs(e.clientX - start.x) > REPEAT_CANCEL_PX ||
      Math.abs(e.clientY - start.y) > REPEAT_CANCEL_PX
    ) {
      stopRepeat()
    }
  }

  const togglePanel = (target: Exclude<MobileBottomPanel, 'none'>): void => {
    setActivePanel((prev) => (prev === target ? 'none' : target))
  }

  const handleOpenShortcutManager = (): void => {
    if (onOpenShortcutManager) onOpenShortcutManager()
    else setFallbackShortcutDrawerOpen(true)
  }

  const handleOpenToolbarManager = (): void => {
    if (onOpenToolbarManager) onOpenToolbarManager()
    else setFallbackToolbarDrawerOpen(true)
  }

  return (
    <div
      className="term-mobile-controls"
      data-testid="terminal-mobile-controls"
      data-active-panel={activePanel}
    >
      {activePanel === 'sendbox' ? (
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
        aria-label={t(TERMINAL_COPY.customizeKeys)}
        onMouseDown={preventFocusEvent}
      >
        <div className="term-mobile-keybar-scroll">
          {resolvedToolbarItems.map((item) => {
            const isCtrlActive = item.modifier === 'ctrl' && ctrlLatched
            const isRunning =
              item.kind === 'keybinding' &&
              item.keybinding !== undefined &&
              runningMacroId === item.keybinding.id
            const classes = [
              'term-keycap',
              isCtrlActive ? 'term-keycap--active' : '',
              item.danger ? 'term-keycap--danger' : '',
              item.kind === 'keybinding' ? 'term-keycap--macro' : '',
              isRunning ? 'term-keycap--running' : '',
            ]
              .filter(Boolean)
              .join(' ')

            return (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                aria-pressed={item.modifier === 'ctrl' ? ctrlLatched : undefined}
                className={classes}
                onPointerDown={(e) => handleKeyPointerDown(e, item)}
                onPointerMove={handleKeyPointerMove}
                onPointerUp={stopRepeat}
                onPointerCancel={stopRepeat}
                onPointerLeave={stopRepeat}
                onMouseDown={preventFocusEvent}
                onTouchStart={preventFocusEvent}
                onClick={() => triggerToolbarItem(item)}
              >
                {item.label}
              </button>
            )
          })}
        </div>

        <div className="term-mobile-keybar-trailing">
          <IconButton
            variant={activePanel === 'sendbox' ? 'secondary' : 'ghost'}
            size="sm"
            icon="message-square"
            active={activePanel === 'sendbox'}
            aria-pressed={activePanel === 'sendbox'}
            label={t(TERMINAL_INPUT_COPY.toggleSendBox)}
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onClick={() => togglePanel('sendbox')}
          />
          <IconButton
            variant={activePanel === 'shortcut-deck' ? 'secondary' : 'ghost'}
            size="sm"
            icon="zap"
            active={activePanel === 'shortcut-deck'}
            aria-pressed={activePanel === 'shortcut-deck'}
            label={t(TERMINAL_INPUT_COPY.toggleShortcutDeck)}
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onClick={() => togglePanel('shortcut-deck')}
          />
          <IconButton
            variant={activePanel === 'virtual-keyboard' ? 'secondary' : 'ghost'}
            size="sm"
            icon="sliders"
            active={activePanel === 'virtual-keyboard'}
            aria-pressed={activePanel === 'virtual-keyboard'}
            label={t(TERMINAL_COPY.virtualKeyboard)}
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onClick={() => togglePanel('virtual-keyboard')}
          />
          {onScrollBottom ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon="arrow-down-to-line"
              label={t(TERMINAL_COPY.scrollBottom)}
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onClick={onScrollBottom}
            />
          ) : null}
          {onOpenSelectMode ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon="copy"
              label={t(TERMINAL_COPY.selectText)}
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onClick={onOpenSelectMode}
            />
          ) : null}
          <IconButton
            variant="ghost"
            size="sm"
            icon="settings"
            label={t(TERMINAL_INPUT_COPY.manageToolbar)}
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onClick={handleOpenToolbarManager}
          />
        </div>
      </div>

      {activePanel === 'virtual-keyboard' ? (
        <MobileVirtualKeyboard
          disabled={disabled}
          ctrlActive={ctrlLatched}
          onInput={onSendSequence}
          onBackspace={() => onSendSequence('\x7f')}
          onEnter={() => onSendSequence('\r')}
          onConsumeCtrl={() => setCtrlLatched(false)}
          onClose={() => setActivePanel('none')}
        />
      ) : null}

      {activePanel === 'shortcut-deck' ? (
        <MobileShortcutDeck
          keybindings={prefs.keybindings}
          disabled={disabled}
          runningId={runningMacroId}
          onRunKeybinding={runKeybinding}
          onManage={handleOpenShortcutManager}
          onClose={() => setActivePanel('none')}
        />
      ) : null}

      {!onOpenShortcutManager && fallbackShortcutDrawerOpen ? (
        <KeybindingManagerDrawer
          open={fallbackShortcutDrawerOpen}
          inline={inlineDrawer}
          onClose={() => setFallbackShortcutDrawerOpen(false)}
        />
      ) : null}

      {!onOpenToolbarManager && fallbackToolbarDrawerOpen ? (
        <MobileToolbarManagerDrawer
          open={fallbackToolbarDrawerOpen}
          inline={inlineDrawer}
          onClose={() => setFallbackToolbarDrawerOpen(false)}
        />
      ) : null}
    </div>
  )
}
