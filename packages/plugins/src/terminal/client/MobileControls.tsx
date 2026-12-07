/**
 * `tern`-style `flex-wrap` Mobile Terminal Keybar, Composer-grade `SendBox` host,
 * `MobileShortcutDeck`, and built-in `MobileVirtualKeyboard` coordinator (`MobileControls`):
 * - Desktop (`> 860px` & fine pointer) hides automatically unless explicitly opted-in via
 *   `visibility="show"` from the `...` menu; mobile (`<= 860px` or coarse pointer) shows by default;
 * - Flow keycap container (`flex-wrap; max-height: 112px; overflow-y: auto` when expanded; single
 *   horizontal scroll row when collapsed, persisted via `usePersistedState('mobile-toolbar-expanded')`)
 *   + pinned right-side vertical column `[Collapse Chevron]` + `[Settings Gear]`;
 * - Full 3-modifier (`Ctrl` / `Alt` / `Shift`) 3-state machine (`off` -> `once` -> double-tap <= 350ms
 *   `locked` with crisp bottom lock bar), applied to toolbar keys, `SendBox` `beforeinput` passthrough,
 *   and `MobileVirtualKeyboard`;
 * - Dynamic rendering of built-in special toolbar items (`ctrl`, `alt`, `shift`, `sendbox`,
 *   `keyboard`, `shortcuts`, `select`), repeatable terminal keys (arrows/backspace, 350ms/75ms repeat),
 *   and user-configured shortcut IDs (`kb:<id>`) from server-synced `preferences`;
 * - Strict 4-panel mutual exclusion (`'none' | 'sendbox' | 'virtual-keyboard' | 'shortcuts'`) with
 *   hard `.xterm-helper-textarea` lock via `syncXtermTextareaMobileLock` whenever `sendbox`,
 *   `virtual-keyboard`, or `shortcuts` is open so tapping the terminal NEVER pops the OS keyboard.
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
import { Button, EmptyState, HelmxIcon, IconButton, Kbd, usePersistedState, type HelmxIconName } from '@helmx/ui'
import { usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  parsePersistedBoolean,
  type KeybarVisibilityOverride,
} from './types.ts'
import {
  INITIAL_MOBILE_MODIFIERS,
  MODIFIER_DOUBLE_TAP_MS,
  SHORTCUT_ICON_OPTIONS,
  TERMINAL_INPUT_COPY,
  TERMINAL_PREFERENCES_DOC,
  advanceMobileModifierMode,
  applyMobileModifiersToInput,
  consumeOneShotModifiers,
  createKeybindingRunner,
  extractKeybindingSendBoxText,
  formatKeybindingStepsSummary,
  hasActiveMobileModifier,
  isCompactShortcutKbd,
  isShortcutSummaryRedundant,
  parseMobileBottomPanel,
  parsePreferencesDoc,
  partitionKeybindingsByPreset,
  resolveMobileToolbarItem,
  syncXtermTextareaMobileLock,
  type CtrlModifierMode,
  type KeybindingRunner,
  type MobileBottomPanel,
  type MobileModifierMode,
  type MobileModifierName,
  type MobileModifierState,
  type ResolvedMobileToolbarItem,
  type TerminalKeybinding,
  type TerminalPreferencesDoc,
  type XtermSendBoxTarget,
} from './keybindings.ts'
import { MobileVirtualKeyboard } from './MobileVirtualKeyboard.tsx'
import { SendBox } from './SendBox.tsx'

export interface MobileShortcutDeckProps {
  keybindings: readonly TerminalKeybinding[]
  runningId: string | null
  disabled?: boolean
  /** When true, tapping a shortcut keeps the deck open for repeated taps instead of auto-closing. */
  pinned?: boolean
  onPinnedChange?: (next: boolean) => void
  onRunKeybinding: (binding: TerminalKeybinding) => void
  onOpenManage?: () => void
  onClose: () => void
}

function preventFocusEvent(
  e: PointerEvent<HTMLElement> | MouseEvent<HTMLElement> | TouchEvent<HTMLElement>,
): void {
  if ('cancelable' in e && e.cancelable === false) return
  e.preventDefault()
}

function resolveDeckIcon(icon: string | undefined): HelmxIconName {
  if (icon && (SHORTCUT_ICON_OPTIONS as readonly string[]).includes(icon)) {
    return icon as HelmxIconName
  }
  return 'zap'
}

/**
 * Non-modal 2-column compact shortcut macro deck docked below the mobile keybar.
 * Tapping a shortcut dispatches its sequence immediately and auto-closes the deck by default
 * (mirrors desktop popover); toggling the header Pin button keeps it open for repeated taps.
 */
export function MobileShortcutDeck({
  keybindings,
  runningId,
  disabled = false,
  pinned = false,
  onPinnedChange,
  onRunKeybinding,
  onOpenManage,
  onClose,
}: MobileShortcutDeckProps): ReactNode {
  const t = usePluginTranslator()

  return (
    <div
      className="term-shortcut-deck"
      role="region"
      aria-label={t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}
      data-testid="terminal-mobile-shortcut-deck"
      onMouseDown={preventFocusEvent}
    >
      <div className="term-shortcut-deck-header">
        <div className="term-shortcut-deck-title">
          <HelmxIcon name="zap" size={14} />
          <span>{t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}</span>
          <span className="mono term-shortcut-deck-count">({keybindings.length})</span>
        </div>
        <div className="term-shortcut-deck-actions">
          {onPinnedChange ? (
            <IconButton
              variant={pinned ? 'secondary' : 'ghost'}
              size="xs"
              icon="pin"
              active={pinned}
              aria-pressed={pinned}
              label={
                pinned
                  ? t(TERMINAL_INPUT_COPY.shortcutDeckUnpin)
                  : t(TERMINAL_INPUT_COPY.shortcutDeckPin)
              }
              data-testid="terminal-shortcut-deck-pin"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onTouchStart={preventFocusEvent}
              onClick={() => onPinnedChange(!pinned)}
            />
          ) : null}
          {onOpenManage ? (
            <Button
              variant="secondary"
              size="xs"
              icon="settings"
              data-testid="terminal-shortcut-deck-manage"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onClick={onOpenManage}
            >
              {t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
            </Button>
          ) : null}
          <IconButton
            variant="ghost"
            size="xs"
            icon="chevron-down"
            label={t(TERMINAL_INPUT_COPY.shortcutDeckClose)}
            data-testid="terminal-shortcut-deck-close"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onClick={onClose}
          />
        </div>
      </div>

      <div className="term-shortcut-deck-body">
        {keybindings.length === 0 ? (
          <EmptyState
            compact
            icon="zap"
            title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
            action={
              onOpenManage ? (
                <Button variant="secondary" size="xs" onClick={onOpenManage}>
                  {t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="term-shortcut-deck-grid" data-testid="terminal-shortcut-deck-grid">
            {keybindings.map((kb) => {
              const isRunning = runningId === kb.id
              const summary = formatKeybindingStepsSummary(kb.steps)
              const redundant = isShortcutSummaryRedundant(kb.label, summary)
              const showKbd = !redundant && isCompactShortcutKbd(kb.steps, summary)
              const tooltip = redundant ? kb.label : `${kb.label} — ${summary}`
              return (
                <button
                  key={kb.id}
                  type="button"
                  disabled={disabled}
                  title={tooltip}
                  className={`term-shortcut-deck-item${isRunning ? ' term-shortcut-deck-item--running' : ''}`}
                  data-testid={`terminal-shortcut-deck-item-${kb.id}`}
                  onPointerDown={preventFocusEvent}
                  onMouseDown={preventFocusEvent}
                  onTouchStart={preventFocusEvent}
                  onClick={() => onRunKeybinding(kb)}
                >
                  <span className="term-shortcut-deck-item-main">
                    <HelmxIcon
                      name={isRunning ? 'loader' : resolveDeckIcon(kb.icon)}
                      size={13}
                      className={isRunning ? 'term-shortcut-running-spin' : undefined}
                    />
                    <span className="term-shortcut-deck-item-label">{kb.label}</span>
                  </span>
                  {showKbd ? <Kbd size="sm">{summary}</Kbd> : null}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export interface MobileControlsProps {
  disabled?: boolean
  /** Protocol-level send lock for SendBox submit/attach actions (defaults to `disabled`). */
  sendDisabled?: boolean
  /** Invoked when the user attempts to submit SendBox while `sendDisabled` is true. */
  onBlockedAttempt?: () => void
  /** Responsive visibility override (`auto` hides on fine-pointer desktop, `show` forces visible, `hide` hides). */
  visibility?: KeybarVisibilityOverride
  onSendSequence: (sequence: string) => void
  onOpenSelectMode?: () => void
  /** Optional externally synced 3-state Ctrl mode (backwards-compatible with `TerminalViewport.tsx`). */
  ctrlMode?: CtrlModifierMode
  onCtrlModeChange?: (next: CtrlModifierMode) => void
  /** Optional externally synced full 3-modifier state (`ctrl`/`alt`/`shift`). */
  modifiers?: MobileModifierState
  onModifiersChange?: (next: MobileModifierState) => void
  /** Active terminal ID for SendBox `@` workspace file completion. */
  terminalId?: string
  /** Active terminal preset ID for preset-scoped shortcut recommendations. */
  activePresetId?: string
  /** Accessor to the live xterm instance for mobile textarea hard-lock & bracketed paste detection. */
  getXterm?: () => XtermSendBoxTarget | null
  /** Notifies viewport when a bottom deck (`virtual-keyboard` or `shortcuts`) opens/closes. */
  onPanelOpenChange?: (locked: boolean) => void
  /** Notifies viewport of active mobile bottom panel transitions (`none` | `sendbox` | `virtual-keyboard` | `shortcuts`). */
  onActivePanelChange?: (panel: MobileBottomPanel) => void
  /** Optional server-synced preferences override (defaults to `usePluginDoc('preferences')`). */
  preferences?: TerminalPreferencesDoc
  /** Opens `MobileToolbarManagerDrawer` when tapping the pinned right-side Settings Gear button. */
  onOpenToolbarManager?: () => void
  /** Opens `KeybindingManagerDrawer` when tapping Manage inside `MobileShortcutDeck`. */
  onOpenKeybindingManager?: () => void
  /** Uploads pasted/picked images and returns node-local paths for SendBox insertion. */
  onUploadImages?: (files: readonly File[]) => Promise<readonly string[]>
}

const REPEAT_DELAY_MS = 350
const REPEAT_INTERVAL_MS = 75
const REPEAT_CANCEL_PX = 12

export function MobileControls({
  disabled = false,
  sendDisabled,
  onBlockedAttempt,
  visibility = 'auto',
  onSendSequence,
  onOpenSelectMode,
  ctrlMode: ctrlModeProp,
  onCtrlModeChange,
  modifiers: modifiersProp,
  onModifiersChange,
  terminalId,
  activePresetId,
  getXterm,
  onPanelOpenChange,
  onActivePanelChange,
  preferences: preferencesProp,
  onOpenToolbarManager,
  onOpenKeybindingManager,
  onUploadImages,
}: MobileControlsProps): ReactNode {
  const t = usePluginTranslator()
  const rawPrefs = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  const prefs = useMemo(
    () => preferencesProp ?? parsePreferencesDoc(rawPrefs),
    [preferencesProp, rawPrefs],
  )

  // Strictly device-local per-tab bottom panel state (`none` | `sendbox` | `virtual-keyboard` | `shortcuts`).
  const [activePanel, setActivePanel] = usePersistedState<MobileBottomPanel>(
    'mobile-bottom-panel',
    'none',
    {
      tier: 'session',
      parse: parseMobileBottomPanel,
    },
  )

  // Expanded flex-wrap multi-row flow rail by default; collapsible to a 1-row horizontal strip.
  const [toolbarExpanded, setToolbarExpanded] = usePersistedState<boolean>(
    'mobile-toolbar-expanded',
    true,
    {
      tier: 'local',
      parse: parsePersistedBoolean,
    },
  )

  // Auto-close MobileShortcutDeck after tapping a macro by default; Pin keeps it open for rapid taps.
  const [shortcutDeckPinned, setShortcutDeckPinned] = usePersistedState<boolean>(
    'mobile-shortcut-deck-pinned',
    false,
    {
      tier: 'local',
      parse: parsePersistedBoolean,
    },
  )

  const [internalModifiers, setInternalModifiers] =
    useState<MobileModifierState>(INITIAL_MOBILE_MODIFIERS)
  const [runningShortcutId, setRunningShortcutId] = useState<string | null>(null)
  // Auto-focus mobile SendBox only when explicitly opened via the keybar toggle,
  // never when restored from persisted session state across terminal switches.
  const [autoFocusSendBox, setAutoFocusSendBox] = useState(false)
  const [pendingSendBoxInsert, setPendingSendBoxInsert] = useState<{
    seq: number
    text: string
  } | null>(null)
  const insertSeqRef = useRef(0)

  const effectiveModifiers: MobileModifierState = useMemo(() => {
    if (modifiersProp !== undefined) return modifiersProp
    if (ctrlModeProp !== undefined) {
      return {
        ctrl: ctrlModeProp,
        alt: internalModifiers.alt,
        shift: internalModifiers.shift,
      }
    }
    return internalModifiers
  }, [modifiersProp, ctrlModeProp, internalModifiers])

  const effectiveModifiersRef = useRef<MobileModifierState>(effectiveModifiers)
  effectiveModifiersRef.current = effectiveModifiers

  const updateModifiers = useCallback(
    (next: MobileModifierState): void => {
      const prev = effectiveModifiersRef.current
      effectiveModifiersRef.current = next
      if (modifiersProp === undefined) {
        setInternalModifiers(next)
      }
      onModifiersChange?.(next)
      if (next.ctrl !== prev.ctrl) {
        onCtrlModeChange?.(next.ctrl)
      }
    },
    [modifiersProp, onModifiersChange, onCtrlModeChange],
  )

  const consumeOnceModifiers = useCallback((): void => {
    const current = effectiveModifiersRef.current
    const next = consumeOneShotModifiers(current)
    if (next !== current) {
      updateModifiers(next)
    }
  }, [updateModifiers])

  const clearAllModifiers = useCallback((): void => {
    if (hasActiveMobileModifier(effectiveModifiersRef.current)) {
      updateModifiers(INITIAL_MOBILE_MODIFIERS)
    }
  }, [updateModifiers])

  const sendSequenceRef = useRef(onSendSequence)
  sendSequenceRef.current = onSendSequence
  const getXtermRef = useRef(getXterm)
  getXtermRef.current = getXterm
  const onPanelOpenChangeRef = useRef(onPanelOpenChange)
  onPanelOpenChangeRef.current = onPanelOpenChange
  const onActivePanelChangeRef = useRef(onActivePanelChange)
  onActivePanelChangeRef.current = onActivePanelChange
  const wasXtermLockedRef = useRef(false)
  const wasBottomDeckOpenRef = useRef(false)
  const lastModTapAtRef = useRef<Record<MobileModifierName, number>>({
    ctrl: 0,
    alt: 0,
    shift: 0,
  })

  // Abortable multi-step shortcut runner (40ms implicit delay).
  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (runnerRef.current === null) {
    runnerRef.current = createKeybindingRunner((seq) => sendSequenceRef.current(seq), {
      onStateChange: (active) => setRunningShortcutId(active),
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

  const effectivePanel: MobileBottomPanel = visibility === 'hide' ? 'none' : activePanel
  // CRITICAL MUTUAL EXCLUSION: Hard-lock `.xterm-helper-textarea` whenever virtual-keyboard,
  // sendbox, OR shortcuts deck is open so tapping the terminal canvas NEVER wakes the OS keyboard.
  const shouldLockXterm =
    effectivePanel === 'virtual-keyboard' ||
    effectivePanel === 'sendbox' ||
    effectivePanel === 'shortcuts'
  const isBottomDeckOpen =
    effectivePanel === 'virtual-keyboard' || effectivePanel === 'shortcuts'

  useEffect(() => {
    const term = getXtermRef.current?.() ?? null
    syncXtermTextareaMobileLock(term, shouldLockXterm)
    wasXtermLockedRef.current = shouldLockXterm
  }, [shouldLockXterm])

  useEffect(() => {
    if (isBottomDeckOpen !== wasBottomDeckOpenRef.current) {
      wasBottomDeckOpenRef.current = isBottomDeckOpen
      onPanelOpenChangeRef.current?.(isBottomDeckOpen)
    }
  }, [isBottomDeckOpen])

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
      if (wasBottomDeckOpenRef.current) {
        wasBottomDeckOpenRef.current = false
        onPanelOpenChangeRef.current?.(false)
      }
    }
  }, [])

  // Press-hold auto-repeat for repeatable keys (arrows + backspace: 350ms delay, 75ms interval, >12px cancel).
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

  const sendModifiableSequence = useCallback(
    (rawSequence: string, direct = false): void => {
      if (disabled || rawSequence === '') return
      if (direct) {
        sendSequenceRef.current(rawSequence)
        return
      }
      const mods = effectiveModifiersRef.current
      if (!hasActiveMobileModifier(mods)) {
        sendSequenceRef.current(rawSequence)
        return
      }
      const encoded = applyMobileModifiersToInput(rawSequence, mods)
      consumeOnceModifiers()
      sendSequenceRef.current(encoded)
    },
    [disabled, consumeOnceModifiers],
  )

  const startKeyRepeat = (e: PointerEvent<HTMLButtonElement>, sequence: string): void => {
    e.preventDefault()
    if (disabled) return
    stopRepeat()
    didRepeatRef.current = false
    repeatStartRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY }
    repeatDelayRef.current = setTimeout(() => {
      repeatDelayRef.current = null
      if (!repeatStartRef.current) return
      didRepeatRef.current = true
      sendModifiableSequence(sequence, false)
      repeatIntervalRef.current = setInterval(() => {
        sendModifiableSequence(sequence, false)
      }, REPEAT_INTERVAL_MS)
    }, REPEAT_DELAY_MS)
  }

  const handleRepeatPointerMove = (e: PointerEvent<HTMLButtonElement>): void => {
    const start = repeatStartRef.current
    if (!start || start.pointerId !== e.pointerId) return
    if (
      Math.abs(e.clientX - start.x) > REPEAT_CANCEL_PX ||
      Math.abs(e.clientY - start.y) > REPEAT_CANCEL_PX
    ) {
      stopRepeat()
    }
  }

  const triggerRepeatableClick = (sequence: string): void => {
    if (disabled) return
    if (didRepeatRef.current) {
      didRepeatRef.current = false
      return
    }
    sendModifiableSequence(sequence, false)
  }

  const handleModifierTap = (mod: MobileModifierName): void => {
    if (disabled) return
    const now = Date.now()
    const prev = effectiveModifiersRef.current[mod]
    const isDoubleTap = prev === 'once' && now - lastModTapAtRef.current[mod] <= MODIFIER_DOUBLE_TAP_MS
    const nextMode = advanceMobileModifierMode(prev, isDoubleTap)
    lastModTapAtRef.current[mod] = nextMode === 'once' ? now : 0
    updateModifiers({
      ...effectiveModifiersRef.current,
      [mod]: nextMode,
    })
  }

  const handleRunKeybinding = useCallback(
    (binding: TerminalKeybinding, options?: { fromDeck?: boolean }): void => {
      if (disabled) return
      if (binding.target === 'sendbox') {
        const text = extractKeybindingSendBoxText(binding)
        insertSeqRef.current += 1
        setPendingSendBoxInsert({ seq: insertSeqRef.current, text })
        setAutoFocusSendBox(true)
        setActivePanel('sendbox')
        return
      }
      const runner = runnerRef.current
      if (!runner) return
      if (runner.activeId() === binding.id) {
        runner.cancel()
        return
      }
      void runner.run(binding)
      if (options?.fromDeck && !shortcutDeckPinned) {
        setActivePanel('none')
      }
    },
    [disabled, setActivePanel, shortcutDeckPinned],
  )

  const handleRunDeckKeybinding = useCallback(
    (binding: TerminalKeybinding): void => {
      handleRunKeybinding(binding, { fromDeck: true })
    },
    [handleRunKeybinding],
  )

  const orderedDeckKeybindings = useMemo(() => {
    const { recommended, others } = partitionKeybindingsByPreset(prefs.keybindings, activePresetId)
    return [...recommended, ...others]
  }, [prefs.keybindings, activePresetId])

  useEffect(() => {
    if (autoFocusSendBox) {
      setAutoFocusSendBox(false)
    }
  }, [autoFocusSendBox])

  const togglePanel = (target: Exclude<MobileBottomPanel, 'none'>): void => {
    const openingSendBox = target === 'sendbox' && activePanel !== 'sendbox'
    setAutoFocusSendBox(openingSendBox)
    setActivePanel((prev) => (prev === target ? 'none' : target))
  }

  const resolvedToolbarItems = useMemo<ResolvedMobileToolbarItem[]>(() => {
    const out: ResolvedMobileToolbarItem[] = []
    for (const id of prefs.mobileToolbarIds) {
      const resolved = resolveMobileToolbarItem(id, prefs.keybindings)
      if (resolved) out.push(resolved)
    }
    return out
  }, [prefs.mobileToolbarIds, prefs.keybindings])

  if (visibility === 'hide') {
    return null
  }

  const vkOpen = activePanel === 'virtual-keyboard'
  const sendBoxOpen = activePanel === 'sendbox'
  const shortcutsOpen = activePanel === 'shortcuts'
  const hasDeckOpen = vkOpen || shortcutsOpen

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

  return (
    <div
      className={`term-mobile-controls term-mobile-controls--${visibility}${hasDeckOpen ? ' term-mobile-controls--vk-open' : ''}`}
      data-testid="terminal-mobile-controls"
      data-visibility={visibility}
      data-active-panel={activePanel}
      data-expanded={toolbarExpanded ? 'true' : 'false'}
    >
      {sendBoxOpen ? (
        <SendBox
          mode="mobile"
          terminalId={terminalId}
          disabled={sendDisabled ?? disabled}
          onBlockedAttempt={onBlockedAttempt}
          getXterm={getXterm}
          onSendSequence={onSendSequence}
          activeModifiers={effectiveModifiers}
          onModifierIntercept={onSendSequence}
          onConsumeOnceModifiers={consumeOnceModifiers}
          onClearModifiers={clearAllModifiers}
          onClose={() => setActivePanel('none')}
          autoFocus={autoFocusSendBox}
          pendingInsert={pendingSendBoxInsert}
          onUploadImages={onUploadImages}
        />
      ) : null}

      <div
        className={`term-mobile-keybar${toolbarExpanded ? ' term-mobile-keybar--expanded' : ' term-mobile-keybar--collapsed'}`}
        role="toolbar"
        tabIndex={-1}
        aria-label={t(TERMINAL_INPUT_COPY.keybarLabel)}
        onMouseDown={preventFocusEvent}
      >
        <div
          className={`term-mobile-keybar-keys ${toolbarExpanded ? 'term-mobile-keybar-keys--wrap' : 'term-mobile-keybar-keys--scroll'}`}
          data-testid="terminal-mobile-keybar-keys"
        >
          {resolvedToolbarItems.map((item) => {
            // 1. Special tool buttons (`sendbox` / `keyboard` / `shortcuts` / `select`)
            if (item.specialAction) {
              if (item.specialAction === 'sendbox') {
                return (
                  <button
                    key={item.id}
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
                )
              }
              if (item.specialAction === 'keyboard') {
                return (
                  <button
                    key={item.id}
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
                )
              }
              if (item.specialAction === 'shortcuts') {
                const shortcutRunning = runningShortcutId !== null
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`term-keycap term-keycap--icon${shortcutsOpen || shortcutRunning ? ' term-keycap--active' : ''}`}
                    aria-pressed={shortcutsOpen}
                    aria-label={t(TERMINAL_INPUT_COPY.toggleShortcutDeck)}
                    data-running={shortcutRunning ? 'true' : undefined}
                    data-testid="terminal-keybar-shortcuts-toggle"
                    onPointerDown={preventFocusEvent}
                    onMouseDown={preventFocusEvent}
                    onTouchStart={preventFocusEvent}
                    onClick={() => togglePanel('shortcuts')}
                  >
                    <HelmxIcon
                      name={shortcutRunning && !shortcutsOpen ? 'loader' : 'zap'}
                      size={14}
                      className={
                        shortcutRunning && !shortcutsOpen ? 'term-shortcut-running-spin' : undefined
                      }
                    />
                  </button>
                )
              }
              return (
                <button
                  key={item.id}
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
              )
            }

            // 2. 3-state modifier keys (`ctrl`, `alt`, `shift`)
            if (item.modifier) {
              const mod = item.modifier
              const modMode = effectiveModifiers[mod]
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={disabled}
                  aria-pressed={modMode !== 'off'}
                  aria-label={getModifierAriaLabel(item.label, modMode)}
                  data-modifier-mode={modMode}
                  {...(mod === 'ctrl' ? { 'data-ctrl-mode': modMode } : {})}
                  data-testid={`terminal-keybar-${mod}`}
                  className={`term-keycap${modMode === 'once' ? ' term-keycap--active' : modMode === 'locked' ? ' term-keycap--locked' : ''}`}
                  onPointerDown={preventFocusEvent}
                  onMouseDown={preventFocusEvent}
                  onTouchStart={preventFocusEvent}
                  onClick={() => handleModifierTap(mod)}
                >
                  <span>{item.label}</span>
                  {modMode === 'locked' ? (
                    <span className="term-keycap-lock-bar" aria-hidden="true" />
                  ) : null}
                </button>
              )
            }

            // 3. User-configured shortcut macro (`kb:<id>`)
            if (item.kind === 'keybinding' && item.keybinding) {
              const kb = item.keybinding
              const isRunning = runningShortcutId === kb.id
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={disabled}
                  className={`term-keycap term-keycap--macro${isRunning ? ' term-keycap--active' : ''}`}
                  data-testid={`terminal-keybar-kb-${kb.id}`}
                  onPointerDown={preventFocusEvent}
                  onMouseDown={preventFocusEvent}
                  onTouchStart={preventFocusEvent}
                  onClick={() => handleRunKeybinding(kb)}
                >
                  <span>{item.label}</span>
                </button>
              )
            }

            // 4. Repeatable built-in terminal keys (arrows & backspace)
            const seq = item.sequence ?? ''
            if (item.repeatable) {
              const ariaLabel =
                item.id === 'arrow-left'
                  ? 'Left'
                  : item.id === 'arrow-down'
                    ? 'Down'
                    : item.id === 'arrow-up'
                      ? 'Up'
                      : item.id === 'arrow-right'
                        ? 'Right'
                        : t(TERMINAL_INPUT_COPY.vkBackspace)
              const isIconKey = item.displayMode === 'icon' && item.icon !== undefined
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={disabled}
                  aria-label={ariaLabel}
                  title={ariaLabel}
                  className={`term-keycap${isIconKey ? ' term-keycap--icon' : ''}`}
                  onPointerDown={(e) => startKeyRepeat(e, seq)}
                  onPointerMove={handleRepeatPointerMove}
                  onPointerUp={stopRepeat}
                  onPointerCancel={stopRepeat}
                  onPointerLeave={stopRepeat}
                  onMouseDown={preventFocusEvent}
                  onTouchStart={preventFocusEvent}
                  onClick={() => triggerRepeatableClick(seq)}
                >
                  {isIconKey ? <HelmxIcon name={item.icon} size={14} /> : item.label}
                </button>
              )
            }

            // 5. Standard built-in terminal keys (`Esc`, `Tab`, `^C`, `↵`, symbols, etc.)
            const isIconKey = item.displayMode === 'icon' && item.icon !== undefined
            const ariaLabel =
              item.id === 'ctrl-c'
                ? 'Ctrl+C'
                : item.id === 'enter'
                  ? t(TERMINAL_INPUT_COPY.vkEnter)
                  : isIconKey
                    ? item.label
                    : undefined
            return (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                aria-label={ariaLabel}
                title={ariaLabel}
                className={`term-keycap${isIconKey ? ' term-keycap--icon' : ''}${item.danger ? ' term-keycap--danger' : ''}`}
                onPointerDown={preventFocusEvent}
                onMouseDown={preventFocusEvent}
                onTouchStart={preventFocusEvent}
                onClick={() => {
                  if (disabled) return
                  if (item.id === 'ctrl-c') {
                    runnerRef.current?.cancel()
                  }
                  sendModifiableSequence(seq, Boolean(item.direct))
                }}
              >
                {isIconKey ? <HelmxIcon name={item.icon} size={14} /> : item.label}
              </button>
            )
          })}
        </div>

        {/* Pinned right-side column: [Collapse Chevron] + [Settings Gear] */}
        <div
          className={`term-mobile-keybar-aside${toolbarExpanded ? ' term-mobile-keybar-aside--col' : ' term-mobile-keybar-aside--row'}`}
        >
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

          <button
            type="button"
            className="term-mobile-keybar-toggle"
            disabled={!onOpenToolbarManager}
            aria-label={t(TERMINAL_INPUT_COPY.manageToolbar)}
            title={t(TERMINAL_INPUT_COPY.manageToolbar)}
            data-testid="terminal-keybar-settings-btn"
            onPointerDown={preventFocusEvent}
            onMouseDown={preventFocusEvent}
            onTouchStart={preventFocusEvent}
            onClick={() => onOpenToolbarManager?.()}
          >
            <HelmxIcon name="settings" size={14} />
          </button>
        </div>
      </div>

      {vkOpen ? (
        <MobileVirtualKeyboard
          disabled={disabled}
          ctrlActive={effectiveModifiers.ctrl !== 'off'}
          onInput={(seq) => {
            const mods = effectiveModifiersRef.current
            // `MobileVirtualKeyboard` already applies `ctrl` when `ctrlActive` is true;
            // layer toolbar `alt`/`shift` cleanly without double-applying `ctrl`.
            const extraMods: MobileModifierState = {
              ctrl: 'off',
              alt: mods.alt,
              shift: mods.shift,
            }
            const finalSeq = hasActiveMobileModifier(extraMods)
              ? applyMobileModifiersToInput(seq, extraMods)
              : seq
            if (mods.alt === 'once' || mods.shift === 'once') {
              consumeOnceModifiers()
            }
            onSendSequence(finalSeq)
          }}
          onBackspace={() => sendModifiableSequence('\x7f', false)}
          onEnter={() => sendModifiableSequence('\r', false)}
          onConsumeCtrl={consumeOnceModifiers}
          onClose={() => setActivePanel('none')}
        />
      ) : null}

      {shortcutsOpen ? (
        <MobileShortcutDeck
          keybindings={orderedDeckKeybindings}
          runningId={runningShortcutId}
          disabled={disabled}
          pinned={shortcutDeckPinned}
          onPinnedChange={setShortcutDeckPinned}
          onRunKeybinding={handleRunDeckKeybinding}
          onOpenManage={onOpenKeybindingManager}
          onClose={() => setActivePanel('none')}
        />
      ) : null}
    </div>
  )
}
