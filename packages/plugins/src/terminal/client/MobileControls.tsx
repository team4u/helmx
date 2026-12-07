/**
 * Quiet Surface Unified Mobile Terminal Dock (`MobileControls`):
 * - Single cohesive `--bg-subtle` dock surface with ONE top hairline separating the terminal
 *   canvas from controls (SendBox + Keybar share the same tray with zero double borders);
 * - Desktop (`> 860px` & fine pointer) hides automatically unless opted-in via `visibility="show"`;
 * - Balanced 7-column CSS Grid when expanded (zero ragged right edges) and smooth edge-faded
 *   single-row horizontal scroll when collapsed (`data-overflow-left` / `data-overflow-right`);
 *   preserves user expand/collapse choice even while OS keyboard, SendBox, or Bottom Deck is open
 *   so modifier keys (`Ctrl`/`Alt`/`Shift`) stay reachable on demand;
 * - Removes permanent `[Settings Gear]` clutter from the keybar (accessible from `...` menu and
 *   Bottom Deck header), leaving only a single slim expand/collapse chevron when idle;
 * - Full 3-modifier (`Ctrl` / `Alt` / `Shift`) 3-state machine (`off` -> `once` -> double-tap
 *   <= 350ms `locked` with solid accent fill) synced 1:1 across keybar, SendBox `beforeinput`,
 *   Fn/Symbols keypad, and embedded raw `MobileVirtualKeyboard`;
 * - Unified 3-tab Bottom Deck (`Macros` | `Fn & Symbols` | `Raw ABC`) with strict mutual exclusion
 *   and hard `.xterm-helper-textarea` lock via `syncXtermTextareaMobileLock`.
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
import {
  Button,
  EmptyState,
  HelmxIcon,
  IconButton,
  Kbd,
  SegmentedControl,
  useIsomorphicLayoutEffect,
  useKeepAliveBoundary,
  usePersistedState,
  type HelmxIconName,
} from '@helmx/ui'
import { usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  parsePersistedBoolean,
  type KeybarVisibilityOverride,
} from './types.ts'
import {
  INITIAL_MOBILE_MODIFIERS,
  MOBILE_DECK_CONTROL_KEYS,
  MOBILE_DECK_FN_KEYS,
  MOBILE_DECK_NAV_KEYS,
  MOBILE_DECK_SYMBOL_KEYS,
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
  parseMobileDeckTab,
  parsePreferencesDoc,
  partitionKeybindingsByPreset,
  resolveMobileToolbarItem,
  syncXtermTextareaMobileLock,
  type CtrlModifierMode,
  type KeybindingRunner,
  type MobileBottomPanel,
  type MobileDeckKeySpec,
  type MobileDeckTab,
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
  onOpenToolbarManager?: () => void
  onClose: () => void
  /** Optional unified deck tab (`shortcuts` default, `fn`, or `keyboard`). */
  activeTab?: MobileDeckTab
  onTabChange?: (next: MobileDeckTab) => void
  /** Sends a key sequence from the `fn` extended keypad tab. */
  onSendDeckKey?: (sequence: string, direct?: boolean) => void
  /** Unified 3-state modifier state synced with keybar & raw keyboard. */
  modifiers?: MobileModifierState
  /** Called when tapping a sticky modifier (`ctrl` / `alt` / `shift`) inside the `fn` tab. */
  onModifierTap?: (mod: MobileModifierName) => void
  /** Renders the embedded raw `MobileVirtualKeyboard` when `activeTab === 'keyboard'`. */
  keyboardSlot?: ReactNode
}

const DECK_FN_MODIFIERS: readonly { id: MobileModifierName; label: string }[] = [
  { id: 'ctrl', label: 'Ctrl' },
  { id: 'alt', label: 'Alt' },
  { id: 'shift', label: 'Shift' },
]

const DECK_FN_CORE_KEYS: readonly MobileDeckKeySpec[] = [
  { id: 'esc', label: 'Esc', sequence: '\x1b' },
  { id: 'tab', label: 'Tab', sequence: '\t' },
  { id: 'enter', label: '↵', sequence: '\r' },
]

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
 * Unified non-modal Bottom Deck docked inside the mobile terminal control dock.
 * Hosts 3 seamless tabs (`Macros` | `Fn & Symbols` | `Raw ABC`) at a fixed calm height
 * so switching tabs never jumps the terminal canvas or wakes the OS native keyboard.
 */
export function MobileShortcutDeck({
  keybindings,
  runningId,
  disabled = false,
  pinned = false,
  onPinnedChange,
  onRunKeybinding,
  onOpenManage,
  onOpenToolbarManager,
  onClose,
  activeTab = 'shortcuts',
  onTabChange,
  onSendDeckKey,
  modifiers,
  onModifierTap,
  keyboardSlot,
}: MobileShortcutDeckProps): ReactNode {
  const t = usePluginTranslator()
  const showTabs = onTabChange !== undefined

  const renderFnKeyButton = (spec: MobileDeckKeySpec, extraClass?: string): ReactNode => (
    <button
      key={spec.id}
      type="button"
      disabled={disabled}
      className={`term-deck-fn-key${extraClass ? ` ${extraClass}` : ''}`}
      data-testid={`terminal-deck-fn-${spec.id}`}
      onPointerDown={preventFocusEvent}
      onMouseDown={preventFocusEvent}
      onTouchStart={preventFocusEvent}
      onClick={() => onSendDeckKey?.(spec.sequence, spec.direct)}
    >
      {spec.label}
    </button>
  )

  return (
    <div
      className="term-shortcut-deck"
      role="region"
      aria-label={t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}
      data-testid="terminal-mobile-shortcut-deck"
      data-deck-tab={activeTab}
      onMouseDown={preventFocusEvent}
    >
      <div className="term-shortcut-deck-header">
        {showTabs ? (
          <SegmentedControl<MobileDeckTab>
            size="sm"
            value={activeTab}
            onValueChange={onTabChange}
            className="term-deck-tabs"
            items={[
              { value: 'shortcuts', label: t(TERMINAL_INPUT_COPY.deckTabShortcuts) },
              { value: 'fn', label: t(TERMINAL_INPUT_COPY.deckTabFn) },
              { value: 'keyboard', label: t(TERMINAL_INPUT_COPY.deckTabKeyboard) },
            ]}
          />
        ) : (
          <div className="term-shortcut-deck-title">
            <HelmxIcon name="zap" size={14} />
            <span>{t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}</span>
            <span className="mono term-shortcut-deck-count">({keybindings.length})</span>
          </div>
        )}
        <div className="term-shortcut-deck-actions">
          {activeTab === 'shortcuts' && onPinnedChange ? (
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
          {activeTab === 'shortcuts' && onOpenManage ? (
            <IconButton
              variant="ghost"
              size="xs"
              icon="sliders"
              label={t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
              data-testid="terminal-shortcut-deck-manage"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onClick={onOpenManage}
            />
          ) : activeTab !== 'shortcuts' && (onOpenToolbarManager ?? onOpenManage) ? (
            <IconButton
              variant="ghost"
              size="xs"
              icon="sliders"
              label={t(TERMINAL_INPUT_COPY.manageToolbar)}
              data-testid="terminal-deck-customize-keybar"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onClick={onOpenToolbarManager ?? onOpenManage}
            />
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

      {activeTab === 'keyboard' && keyboardSlot !== undefined ? (
        <div className="term-shortcut-deck-vk-body" data-testid="terminal-deck-keyboard-panel">
          {keyboardSlot}
        </div>
      ) : activeTab === 'fn' ? (
        <div className="term-shortcut-deck-body term-deck-fn-body" data-testid="terminal-deck-fn-panel">
          {modifiers && onModifierTap ? (
            <div className="term-deck-fn-row term-deck-fn-row--6">
              {DECK_FN_MODIFIERS.map((entry) => {
                const mode = modifiers[entry.id]
                const ariaLabel =
                  mode === 'locked'
                    ? entry.id === 'ctrl'
                      ? t(TERMINAL_INPUT_COPY.ctrlLocked)
                      : `${entry.label} ${t(TERMINAL_INPUT_COPY.modifierLockedSuffix)}`
                    : mode === 'once'
                      ? `${entry.label} ${t(TERMINAL_INPUT_COPY.modifierOnceSuffix)}`
                      : entry.label
                return (
                  <button
                    key={entry.id}
                    type="button"
                    disabled={disabled}
                    aria-pressed={mode !== 'off'}
                    aria-label={ariaLabel}
                    data-modifier-mode={mode}
                    data-testid={`terminal-deck-fn-mod-${entry.id}`}
                    className={`term-deck-fn-key term-deck-fn-key--mod${mode === 'once' ? ' term-deck-fn-key--once' : mode === 'locked' ? ' term-deck-fn-key--locked' : ''}`}
                    onPointerDown={preventFocusEvent}
                    onMouseDown={preventFocusEvent}
                    onTouchStart={preventFocusEvent}
                    onClick={() => onModifierTap(entry.id)}
                  >
                    <span>{entry.label}</span>
                    {mode === 'once' ? (
                      <span className="term-keycap-once-dot" aria-hidden="true" />
                    ) : mode === 'locked' ? (
                      <span className="term-keycap-lock-bar" aria-hidden="true" />
                    ) : null}
                  </button>
                )
              })}
              {DECK_FN_CORE_KEYS.map((spec) => renderFnKeyButton(spec))}
            </div>
          ) : null}
          <div className="term-deck-fn-row term-deck-fn-row--6">
            {MOBILE_DECK_CONTROL_KEYS.map((spec) => renderFnKeyButton(spec, 'term-deck-fn-key--ctrl'))}
          </div>
          <div className="term-deck-fn-row term-deck-fn-row--6">
            {MOBILE_DECK_NAV_KEYS.map((spec) => renderFnKeyButton(spec))}
          </div>
          <div className="term-deck-fn-row term-deck-fn-row--6">
            {MOBILE_DECK_FN_KEYS.slice(0, 6).map((spec) => renderFnKeyButton(spec, 'term-deck-fn-key--subtle'))}
          </div>
          <div className="term-deck-fn-row term-deck-fn-row--6">
            {MOBILE_DECK_FN_KEYS.slice(6).map((spec) => renderFnKeyButton(spec, 'term-deck-fn-key--subtle'))}
          </div>
          <div className="term-deck-fn-row term-deck-fn-row--12">
            {MOBILE_DECK_SYMBOL_KEYS.map((spec) => renderFnKeyButton(spec, 'term-deck-fn-key--sym'))}
          </div>
        </div>
      ) : (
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
      )}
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
  /** Optional mobile OS soft keyboard state hint (kept for viewport callers). */
  osKeyboardOpen?: boolean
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
  /** Opens unified manager on the `keybar` tab. */
  onOpenToolbarManager?: () => void
  /** Opens unified manager on the `macros` tab. */
  onOpenKeybindingManager?: () => void
  /** Uploads pasted/picked images and returns node-local paths for SendBox insertion. */
  onUploadImages?: (files: readonly File[]) => Promise<readonly string[]>
}

const REPEAT_DELAY_MS = 350
const REPEAT_INTERVAL_MS = 75
const REPEAT_CANCEL_PX = 12
const SINGLE_ROW_KEY_THRESHOLD = 7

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
  const keepAliveBoundary = useKeepAliveBoundary()
  const keepAliveBoundaryRef = useRef(keepAliveBoundary)
  keepAliveBoundaryRef.current = keepAliveBoundary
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

  // Last selected tab inside the unified bottom deck (`shortcuts` | `fn` | `keyboard`).
  const [deckTab, setDeckTab] = usePersistedState<MobileDeckTab>(
    'mobile-deck-tab',
    'shortcuts',
    {
      tier: 'session',
      parse: parseMobileDeckTab,
    },
  )

  // User preference for balanced 2-row grid vs single-row strip when idle.
  const [toolbarExpanded, setToolbarExpanded] = usePersistedState<boolean>(
    'mobile-toolbar-expanded',
    true,
    {
      tier: 'local',
      parse: parsePersistedBoolean,
    },
  )

  // Auto-close shortcut deck after tapping a macro by default; Pin keeps it open for rapid taps.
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
  const [autoFocusSendBox, setAutoFocusSendBox] = useState(false)
  const [pendingSendBoxInsert, setPendingSendBoxInsert] = useState<{
    seq: number
    text: string
  } | null>(null)
  const insertSeqRef = useRef(0)

  // Edge fade overflow tracking for single-row horizontal scroll strip.
  const keysStripRef = useRef<HTMLDivElement | null>(null)
  const [stripOverflow, setStripOverflow] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  })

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
  const shouldLockXterm =
    effectivePanel === 'virtual-keyboard' ||
    effectivePanel === 'sendbox' ||
    effectivePanel === 'shortcuts'
  const isBottomDeckOpen =
    effectivePanel === 'virtual-keyboard' || effectivePanel === 'shortcuts'

  const effectiveDeckTab: MobileDeckTab =
    effectivePanel === 'virtual-keyboard' ? 'keyboard' : deckTab === 'keyboard' ? 'shortcuts' : deckTab

  // Sync xterm native-keyboard lock and parent panel-lock state synchronously before paint
  // so ResizeObserver never fires with `fitFrozen === false` when the deck/SendBox opens.
  useIsomorphicLayoutEffect(() => {
    const term = getXtermRef.current?.() ?? null
    syncXtermTextareaMobileLock(term, shouldLockXterm)
    wasXtermLockedRef.current = shouldLockXterm
  }, [shouldLockXterm])

  useIsomorphicLayoutEffect(() => {
    if (isBottomDeckOpen !== wasBottomDeckOpenRef.current) {
      wasBottomDeckOpenRef.current = isBottomDeckOpen
      onPanelOpenChangeRef.current?.(isBottomDeckOpen)
    }
  }, [isBottomDeckOpen])

  useIsomorphicLayoutEffect(() => {
    onActivePanelChangeRef.current?.(effectivePanel)
  }, [effectivePanel])

  useIsomorphicLayoutEffect(() => {
    return () => {
      // Preserve parent panel-lock state across `<Activity mode="hidden">` tab switches;
      // only clear on real unmount.
      if (keepAliveBoundaryRef.current?.isHidden() === true) {
        return
      }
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

  const handleModifierTap = useCallback(
    (mod: MobileModifierName): void => {
      if (disabled) return
      const now = Date.now()
      const prev = effectiveModifiersRef.current[mod]
      const isDoubleTap =
        prev === 'once' && now - lastModTapAtRef.current[mod] <= MODIFIER_DOUBLE_TAP_MS
      const nextMode = advanceMobileModifierMode(prev, isDoubleTap)
      lastModTapAtRef.current[mod] = nextMode === 'once' ? now : 0
      updateModifiers({
        ...effectiveModifiersRef.current,
        [mod]: nextMode,
      })
    },
    [disabled, updateModifiers],
  )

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
    if (target === 'sendbox') {
      const openingSendBox = activePanel !== 'sendbox'
      setAutoFocusSendBox(openingSendBox)
      setActivePanel((prev) => (prev === 'sendbox' ? 'none' : 'sendbox'))
      return
    }
    if (target === 'virtual-keyboard') {
      setAutoFocusSendBox(false)
      if (activePanel === 'virtual-keyboard') {
        setActivePanel('none')
      } else {
        setDeckTab('keyboard')
        setActivePanel('virtual-keyboard')
      }
      return
    }
    // `shortcuts` button toggles the unified Bottom Deck (Macros / Fn / Raw ABC).
    setAutoFocusSendBox(false)
    if (activePanel === 'shortcuts' || activePanel === 'virtual-keyboard') {
      setActivePanel('none')
    } else {
      if (deckTab === 'keyboard') {
        setDeckTab('shortcuts')
      }
      setActivePanel('shortcuts')
    }
  }

  const handleDeckTabChange = (nextTab: MobileDeckTab): void => {
    setDeckTab(nextTab)
    setActivePanel(nextTab === 'keyboard' ? 'virtual-keyboard' : 'shortcuts')
  }

  const resolvedToolbarItems = useMemo<ResolvedMobileToolbarItem[]>(() => {
    const out: ResolvedMobileToolbarItem[] = []
    for (const id of prefs.mobileToolbarIds) {
      const resolved = resolveMobileToolbarItem(id, prefs.keybindings)
      if (resolved) out.push(resolved)
    }
    return out
  }, [prefs.mobileToolbarIds, prefs.keybindings])

  const sendBoxOpen = effectivePanel === 'sendbox'
  const vkOpen = effectivePanel === 'virtual-keyboard'
  const shortcutsOpen = effectivePanel === 'shortcuts'
  const hasDeckOpen = vkOpen || shortcutsOpen
  // Always honor the user's expanded/collapsed preference and keep the toggle accessible
  // so 2-row keys (e.g. Ctrl/Alt/Shift) never vanish when OS keyboard, SendBox, or Deck opens.
  const isGridExpanded = toolbarExpanded
  const showExpandToggle = resolvedToolbarItems.length > SINGLE_ROW_KEY_THRESHOLD

  useEffect(() => {
    const el = keysStripRef.current
    if (!el || isGridExpanded) {
      setStripOverflow((prev) => (prev.left || prev.right ? { left: false, right: false } : prev))
      return
    }
    const sync = (): void => {
      const left = el.scrollLeft > 2
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
      setStripOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
    }
    sync()
    el.addEventListener('scroll', sync, { passive: true })
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null
    ro?.observe(el)
    return () => {
      el.removeEventListener('scroll', sync)
      ro?.disconnect()
    }
  }, [isGridExpanded, resolvedToolbarItems.length, visibility])

  if (visibility === 'hide') {
    return null
  }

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
      className={`term-mobile-controls term-mobile-controls--${visibility}${hasDeckOpen ? ' term-mobile-controls--vk-open' : ''}${sendBoxOpen ? ' term-mobile-controls--sendbox-open' : ''}`}
      data-testid="terminal-mobile-controls"
      data-visibility={visibility}
      data-active-panel={activePanel}
      data-expanded={isGridExpanded ? 'true' : 'false'}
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
        className={`term-mobile-keybar${isGridExpanded ? ' term-mobile-keybar--expanded' : ' term-mobile-keybar--collapsed'}`}
        role="toolbar"
        tabIndex={-1}
        aria-label={t(TERMINAL_INPUT_COPY.keybarLabel)}
        onMouseDown={preventFocusEvent}
      >
        <div
          ref={keysStripRef}
          className={`term-mobile-keybar-keys ${isGridExpanded ? 'term-mobile-keybar-keys--grid' : 'term-mobile-keybar-keys--scroll'}`}
          data-overflow-left={!isGridExpanded && stripOverflow.left ? 'true' : undefined}
          data-overflow-right={!isGridExpanded && stripOverflow.right ? 'true' : undefined}
          data-testid="terminal-mobile-keybar-keys"
        >
          {resolvedToolbarItems.map((item) => {
            // 1. Special dock/tool buttons (`sendbox` / `keyboard` / `shortcuts` / `select`)
            if (item.specialAction) {
              if (item.specialAction === 'sendbox') {
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`term-keycap term-keycap--icon term-keycap--panel${sendBoxOpen ? ' term-keycap--active' : ''}`}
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
                    className={`term-keycap term-keycap--icon term-keycap--panel${vkOpen ? ' term-keycap--active' : ''}`}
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
                const deckActive = shortcutsOpen || vkOpen
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`term-keycap term-keycap--icon term-keycap--panel${deckActive || shortcutRunning ? ' term-keycap--active' : ''}`}
                    aria-pressed={deckActive}
                    aria-label={t(TERMINAL_INPUT_COPY.toggleShortcutDeck)}
                    data-running={shortcutRunning ? 'true' : undefined}
                    data-testid="terminal-keybar-shortcuts-toggle"
                    onPointerDown={preventFocusEvent}
                    onMouseDown={preventFocusEvent}
                    onTouchStart={preventFocusEvent}
                    onClick={() => togglePanel('shortcuts')}
                  >
                    <HelmxIcon
                      name={shortcutRunning && !deckActive ? 'loader' : 'zap'}
                      size={14}
                      className={
                        shortcutRunning && !deckActive ? 'term-shortcut-running-spin' : undefined
                      }
                    />
                  </button>
                )
              }
              return (
                <button
                  key={item.id}
                  type="button"
                  className="term-keycap term-keycap--icon term-keycap--panel"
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
                  className={`term-keycap term-keycap--mod${modMode === 'once' ? ' term-keycap--once' : modMode === 'locked' ? ' term-keycap--locked' : ''}`}
                  onPointerDown={preventFocusEvent}
                  onMouseDown={preventFocusEvent}
                  onTouchStart={preventFocusEvent}
                  onClick={() => handleModifierTap(mod)}
                >
                  <span>{item.label}</span>
                  {modMode === 'once' ? (
                    <span className="term-keycap-once-dot" aria-hidden="true" />
                  ) : modMode === 'locked' ? (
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
                className={`term-keycap${isIconKey ? ' term-keycap--icon' : ''}${item.id === 'ctrl-c' ? ' term-keycap--interrupt' : ''}`}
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

        {/* Single slim expand/collapse chevron when idle (permanent gear removed) */}
        {showExpandToggle ? (
          <div className="term-mobile-keybar-aside">
            <button
              type="button"
              className="term-mobile-keybar-toggle"
              aria-expanded={isGridExpanded}
              aria-label={
                isGridExpanded
                  ? t(TERMINAL_INPUT_COPY.keybarCollapse)
                  : t(TERMINAL_INPUT_COPY.keybarExpand)
              }
              data-testid="terminal-keybar-collapse-toggle"
              onPointerDown={preventFocusEvent}
              onMouseDown={preventFocusEvent}
              onTouchStart={preventFocusEvent}
              onClick={() => setToolbarExpanded((prev) => !prev)}
            >
              <HelmxIcon name={isGridExpanded ? 'chevron-down' : 'chevron-up'} size={14} />
            </button>
          </div>
        ) : null}
      </div>

      {hasDeckOpen ? (
        <MobileShortcutDeck
          keybindings={orderedDeckKeybindings}
          runningId={runningShortcutId}
          disabled={disabled}
          pinned={shortcutDeckPinned}
          onPinnedChange={setShortcutDeckPinned}
          onRunKeybinding={handleRunDeckKeybinding}
          onOpenManage={onOpenKeybindingManager}
          onOpenToolbarManager={onOpenToolbarManager}
          onClose={() => setActivePanel('none')}
          activeTab={effectiveDeckTab}
          onTabChange={handleDeckTabChange}
          modifiers={effectiveModifiers}
          onModifierTap={handleModifierTap}
          onSendDeckKey={(seq, direct) => {
            if (seq === '\x03') runnerRef.current?.cancel()
            sendModifiableSequence(seq, Boolean(direct))
          }}
          keyboardSlot={
            <MobileVirtualKeyboard
              embedded
              disabled={disabled}
              modifiers={effectiveModifiers}
              onModifierTap={handleModifierTap}
              onConsumeModifiers={consumeOnceModifiers}
              onInput={onSendSequence}
              onBackspace={() => sendModifiableSequence('\x7f', false)}
              onEnter={() => sendModifiableSequence('\r', false)}
              onClose={() => setActivePanel('none')}
            />
          }
        />
      ) : null}
    </div>
  )
}
