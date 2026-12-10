/**
 * Quiet Surface Unified Mobile Terminal Dock (`MobileControls`) & Bottom Deck (`MobileShortcutDeck`).
 * Preserves 3-layer mutually exclusive panels (`none` | `sendbox` | `virtual-keyboard` | `shortcuts`),
 * 3-state modifiers (`off` -> `once` -> `locked`), repeatable keys, and `.xterm-helper-textarea` lock.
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
  ToggleChip,
  ToggleChipGroup,
  useIsomorphicLayoutEffect,
  useKeepAliveBoundary,
  usePersistedState,
  type HelmxIconName,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TERMINAL_COPY, parsePersistedBoolean, type KeybarVisibilityOverride } from './types.ts'
import {
  INITIAL_MOBILE_MODIFIERS,
  MOBILE_DECK_CONTROL_KEYS,
  MOBILE_DECK_FN_KEYS,
  MOBILE_DECK_NAV_KEYS,
  MOBILE_DECK_SYMBOL_KEYS,
  MODIFIER_DOUBLE_TAP_MS,
  SHORTCUT_ICON_OPTIONS,
  TERMINAL_INPUT_COPY,
  advanceMobileModifierMode,
  applyMobileModifiersToInput,
  consumeOneShotModifiers,
  createKeybindingRunner,
  extractKeybindingSendBoxText,
  formatKeybindingStepsSummary,
  hasActiveMobileModifier,
  isCompactShortcutKbd,
  isShortcutSummaryRedundant,
  parseMobileDeckTab,
  partitionKeybindingsByProcess,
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
  type ResolvedTerminalProcessContext,
  type TerminalKeybinding,
  type TerminalPreferencesDoc,
  type XtermSendBoxTarget,
} from './keybindings.ts'
import { useTerminalPreferences } from './live-docs.ts'
import { MobileVirtualKeyboard } from './MobileVirtualKeyboard.tsx'
import { SendBox } from './SendBox.tsx'

export interface MobileShortcutDeckProps {
  keybindings: readonly TerminalKeybinding[]
  allKeybindings?: readonly TerminalKeybinding[]
  availableProcesses?: readonly string[]
  processContext?: ResolvedTerminalProcessContext
  onProcessOverrideChange?: (next: string | null) => void
  runningId: string | null
  disabled?: boolean
  pinned?: boolean
  onPinnedChange?: (next: boolean) => void
  onRunKeybinding: (binding: TerminalKeybinding) => void
  onOpenManage?: () => void
  onOpenToolbarManager?: () => void
  onClose: () => void
  activeTab?: MobileDeckTab
  onTabChange?: (next: MobileDeckTab) => void
  onSendDeckKey?: (sequence: string, direct?: boolean) => void
  modifiers?: MobileModifierState
  onModifierTap?: (mod: MobileModifierName) => void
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

const DECK_FN_STATIC_ROWS: readonly {
  rowClass: string
  extraClass?: string
  keys: readonly MobileDeckKeySpec[]
}[] = [
  { rowClass: 'term-deck-fn-row--6', extraClass: 'term-deck-fn-key--ctrl', keys: MOBILE_DECK_CONTROL_KEYS },
  { rowClass: 'term-deck-fn-row--6', keys: MOBILE_DECK_NAV_KEYS },
  { rowClass: 'term-deck-fn-row--6', extraClass: 'term-deck-fn-key--subtle', keys: MOBILE_DECK_FN_KEYS.slice(0, 6) },
  { rowClass: 'term-deck-fn-row--6', extraClass: 'term-deck-fn-key--subtle', keys: MOBILE_DECK_FN_KEYS.slice(6) },
  { rowClass: 'term-deck-fn-row--12', extraClass: 'term-deck-fn-key--sym', keys: MOBILE_DECK_SYMBOL_KEYS },
]

const ARROW_ARIA_LABELS: Readonly<Record<string, string>> = {
  'arrow-left': 'Left',
  'arrow-down': 'Down',
  'arrow-up': 'Up',
  'arrow-right': 'Right',
}

function preventFocusEvent(
  e: PointerEvent<HTMLElement> | MouseEvent<HTMLElement> | TouchEvent<HTMLElement>,
): void {
  if ('cancelable' in e && e.cancelable === false) return
  e.preventDefault()
}

const NO_FOCUS = {
  onPointerDown: preventFocusEvent,
  onMouseDown: preventFocusEvent,
  onTouchStart: preventFocusEvent,
} as const

function resolveDeckIcon(icon: string | undefined): HelmxIconName {
  return icon && (SHORTCUT_ICON_OPTIONS as readonly string[]).includes(icon)
    ? (icon as HelmxIconName)
    : 'zap'
}

function modifierAriaLabel(
  label: string,
  mode: MobileModifierMode,
  t: (entry: { readonly en: string; readonly 'zh-CN': string }) => string,
): string {
  if (mode === 'locked') {
    return label === 'Ctrl'
      ? t(TERMINAL_INPUT_COPY.ctrlLocked)
      : `${label} ${t(TERMINAL_INPUT_COPY.modifierLockedSuffix)}`
  }
  return mode === 'once' ? `${label} ${t(TERMINAL_INPUT_COPY.modifierOnceSuffix)}` : label
}

export function MobileShortcutDeck({
  keybindings,
  allKeybindings,
  availableProcesses = [],
  processContext,
  onProcessOverrideChange,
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
  const [showAllProcesses, setShowAllProcesses] = useState(false)
  const displayedDeckKeybindings =
    showAllProcesses && allKeybindings !== undefined ? allKeybindings : keybindings
  const autoChipLabel = processContext?.detectedProcess
    ? `${t(TERMINAL_INPUT_COPY.kbProcessAutoChip)} (${processContext.detectedProcess})`
    : t(TERMINAL_INPUT_COPY.kbProcessAutoChip)

  const renderFnKeyButton = (spec: MobileDeckKeySpec, extraClass?: string): ReactNode => (
    <button
      key={spec.id}
      type="button"
      disabled={disabled}
      className={`term-deck-fn-key${extraClass ? ` ${extraClass}` : ''}`}
      data-testid={`terminal-deck-fn-${spec.id}`}
      {...NO_FOCUS}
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
        {onTabChange !== undefined ? (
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
          <div className="flex-row-sm term-shortcut-deck-title">
            <HelmxIcon name="zap" size={14} />
            <span>{t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}</span>
            <span className="mono text-muted">({keybindings.length})</span>
          </div>
        )}
        <div className="flex-row-sm shrink-0">
          {activeTab === 'shortcuts' && onPinnedChange ? (
            <IconButton
              variant={pinned ? 'secondary' : 'ghost'}
              size="xs"
              icon="pin"
              active={pinned}
              aria-pressed={pinned}
              label={
                pinned ? t(TERMINAL_INPUT_COPY.shortcutDeckUnpin) : t(TERMINAL_INPUT_COPY.shortcutDeckPin)
              }
              data-testid="terminal-shortcut-deck-pin"
              {...NO_FOCUS}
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
                return (
                  <button
                    key={entry.id}
                    type="button"
                    disabled={disabled}
                    aria-pressed={mode !== 'off'}
                    aria-label={modifierAriaLabel(entry.label, mode, t)}
                    data-modifier-mode={mode}
                    data-testid={`terminal-deck-fn-mod-${entry.id}`}
                    className={`term-deck-fn-key term-deck-fn-key--mod${mode === 'once' ? ' term-deck-fn-key--once' : mode === 'locked' ? ' term-deck-fn-key--locked' : ''}`}
                    {...NO_FOCUS}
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
          {DECK_FN_STATIC_ROWS.map((row, idx) => (
            <div key={idx} className={`term-deck-fn-row ${row.rowClass}`}>
              {row.keys.map((spec) => renderFnKeyButton(spec, row.extraClass))}
            </div>
          ))}
        </div>
      ) : (
        <div className="term-shortcut-deck-body">
          {availableProcesses.length > 0 ? (
            <div
              className="term-process-scope-bar term-process-scope-bar--deck"
              data-testid="terminal-mobile-process-switcher"
              onMouseDown={preventFocusEvent}
            >
              <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)}>
                <ToggleChip
                  size="xs"
                  selected={!showAllProcesses && (processContext?.mode ?? 'auto') === 'auto'}
                  data-testid="terminal-mobile-process-chip-auto"
                  onClick={() => {
                    setShowAllProcesses(false)
                    onProcessOverrideChange?.(null)
                  }}
                >
                  {autoChipLabel}
                </ToggleChip>
                {availableProcesses.map((proc) => (
                  <ToggleChip
                    key={proc}
                    size="xs"
                    mono
                    selected={
                      !showAllProcesses &&
                      processContext?.mode === 'manual' &&
                      processContext.effectiveProcess === proc
                    }
                    data-testid={`terminal-mobile-process-chip-${proc}`}
                    onClick={() => {
                      setShowAllProcesses(false)
                      onProcessOverrideChange?.(proc)
                    }}
                  >
                    {proc}
                  </ToggleChip>
                ))}
                <ToggleChip
                  size="xs"
                  selected={showAllProcesses}
                  data-testid="terminal-mobile-process-chip-all"
                  onClick={() => setShowAllProcesses(true)}
                >
                  {t(TERMINAL_INPUT_COPY.kbProcessAllChip)}
                </ToggleChip>
              </ToggleChipGroup>
            </div>
          ) : null}
          {displayedDeckKeybindings.length === 0 ? (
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
              {displayedDeckKeybindings.map((kb) => {
                const isRunning = runningId === kb.id
                const summary = formatKeybindingStepsSummary(kb.steps)
                const redundant = isShortcutSummaryRedundant(kb.label, summary)
                const showKbd = !redundant && isCompactShortcutKbd(kb.steps, summary)
                return (
                  <button
                    key={kb.id}
                    type="button"
                    disabled={disabled}
                    title={redundant ? kb.label : `${kb.label} — ${summary}`}
                    className={`term-shortcut-deck-item${isRunning ? ' term-shortcut-deck-item--running' : ''}`}
                    data-testid={`terminal-shortcut-deck-item-${kb.id}`}
                    {...NO_FOCUS}
                    onClick={() => onRunKeybinding(kb)}
                  >
                    <span className="flex-row-sm min-w-0 flex-1">
                      <HelmxIcon
                        name={isRunning ? 'loader' : resolveDeckIcon(kb.icon)}
                        size={13}
                        className={isRunning ? 'term-shortcut-running-spin' : undefined}
                      />
                      <span className="truncate">{kb.label}</span>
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
  sendDisabled?: boolean
  onBlockedAttempt?: () => void
  visibility?: KeybarVisibilityOverride
  isVisible?: boolean
  defaultSendBoxOpen?: boolean
  osKeyboardOpen?: boolean
  onSendSequence: (sequence: string) => void
  onOpenSelectMode?: () => void
  ctrlMode?: CtrlModifierMode
  onCtrlModeChange?: (next: CtrlModifierMode) => void
  modifiers?: MobileModifierState
  onModifiersChange?: (next: MobileModifierState) => void
  terminalId?: string
  nodeId?: string
  activePresetId?: string
  activeProcess?: string
  foregroundCommand?: string
  processOverride?: string | null
  onProcessOverrideChange?: (next: string | null) => void
  getXterm?: () => XtermSendBoxTarget | null
  onPanelOpenChange?: (locked: boolean) => void
  onActivePanelChange?: (panel: MobileBottomPanel) => void
  preferences?: TerminalPreferencesDoc
  onOpenToolbarManager?: () => void
  onOpenKeybindingManager?: () => void
  onSaveDraftAsMacro?: (text: string, process?: string) => void
  onUploadAttachments?: (files: readonly File[]) => Promise<readonly string[]>
}

const REPEAT_DELAY_MS = 350
const REPEAT_INTERVAL_MS = 75
const REPEAT_CANCEL_PX = 12
const SINGLE_ROW_KEY_THRESHOLD = 7

type MobileOverlayDeck = 'none' | 'shortcuts' | 'virtual-keyboard'

function parsePersistedSendBoxOverride(raw: unknown): boolean | null | undefined {
  return typeof raw === 'boolean' || raw === null ? raw : undefined
}

export function MobileControls({
  disabled = false,
  sendDisabled,
  onBlockedAttempt,
  visibility = 'auto',
  isVisible = true,
  defaultSendBoxOpen = true,
  onSendSequence,
  onOpenSelectMode,
  ctrlMode: ctrlModeProp,
  onCtrlModeChange,
  modifiers: modifiersProp,
  onModifiersChange,
  terminalId,
  nodeId,
  activePresetId,
  activeProcess,
  foregroundCommand,
  processOverride = null,
  onProcessOverrideChange,
  getXterm,
  onPanelOpenChange,
  onActivePanelChange,
  preferences: preferencesProp,
  onOpenToolbarManager,
  onOpenKeybindingManager,
  onSaveDraftAsMacro,
  onUploadAttachments,
}: MobileControlsProps): ReactNode {
  const t = usePluginTranslator()
  const keepAliveBoundary = useKeepAliveBoundary()
  const keepAliveBoundaryRef = useRef(keepAliveBoundary)
  keepAliveBoundaryRef.current = keepAliveBoundary
  const prefs = useTerminalPreferences(preferencesProp)

  const sendBoxScopeKey = terminalId ? `term:${terminalId}` : undefined
  const [sendBoxOverride, setSendBoxOverride] = usePersistedState<boolean | null>(
    'mobile-sendbox-enabled',
    null,
    {
      tier: 'session',
      scopeKey: sendBoxScopeKey,
      parse: parsePersistedSendBoxOverride,
    },
  )
  const [openDeck, setOpenDeck] = useState<MobileOverlayDeck>('none')
  const [deckTab, setDeckTab] = usePersistedState<MobileDeckTab>('mobile-deck-tab', 'shortcuts', {
    tier: 'session',
    parse: parseMobileDeckTab,
  })
  const [toolbarExpanded, setToolbarExpanded] = usePersistedState<boolean>(
    'mobile-toolbar-expanded',
    true,
    { tier: 'local', parse: parsePersistedBoolean },
  )
  const [shortcutDeckPinned, setShortcutDeckPinned] = usePersistedState<boolean>(
    'mobile-shortcut-deck-pinned',
    false,
    { tier: 'local', parse: parsePersistedBoolean },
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
  const keysStripRef = useRef<HTMLDivElement | null>(null)
  const [stripOverflow, setStripOverflow] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  })

  const effectiveModifiers: MobileModifierState = useMemo(() => {
    if (modifiersProp !== undefined) return modifiersProp
    if (ctrlModeProp !== undefined) {
      return { ctrl: ctrlModeProp, alt: internalModifiers.alt, shift: internalModifiers.shift }
    }
    return internalModifiers
  }, [modifiersProp, ctrlModeProp, internalModifiers])

  const effectiveModifiersRef = useRef<MobileModifierState>(effectiveModifiers)
  effectiveModifiersRef.current = effectiveModifiers

  const updateModifiers = useCallback(
    (next: MobileModifierState): void => {
      const prev = effectiveModifiersRef.current
      effectiveModifiersRef.current = next
      if (modifiersProp === undefined) setInternalModifiers(next)
      onModifiersChange?.(next)
      if (next.ctrl !== prev.ctrl) onCtrlModeChange?.(next.ctrl)
    },
    [modifiersProp, onModifiersChange, onCtrlModeChange],
  )

  const consumeOnceModifiers = useCallback((): void => {
    const current = effectiveModifiersRef.current
    const next = consumeOneShotModifiers(current)
    if (next !== current) updateModifiers(next)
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
  const lastModTapAtRef = useRef<Record<MobileModifierName, number>>({ ctrl: 0, alt: 0, shift: 0 })

  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (runnerRef.current === null) {
    runnerRef.current = createKeybindingRunner((seq) => sendSequenceRef.current(seq), {
      onStateChange: setRunningShortcutId,
    })
  }

  useEffect(() => () => runnerRef.current?.cancel(), [])
  useEffect(() => {
    if (disabled) runnerRef.current?.cancel()
  }, [disabled])

  const prevTerminalIdRef = useRef(terminalId)
  useEffect(() => {
    if (prevTerminalIdRef.current === terminalId) return
    prevTerminalIdRef.current = terminalId
    setOpenDeck('none')
    setAutoFocusSendBox(false)
    setPendingSendBoxInsert(null)
  }, [terminalId])

  const sendBoxEnabled = sendBoxOverride ?? defaultSendBoxOpen
  const activePanel: MobileBottomPanel =
    openDeck !== 'none' ? openDeck : sendBoxEnabled ? 'sendbox' : 'none'
  const isRendered = visibility !== 'hide' && isVisible
  const effectivePanel: MobileBottomPanel = isRendered ? activePanel : 'none'
  const shouldLockXterm =
    effectivePanel === 'virtual-keyboard' ||
    effectivePanel === 'sendbox' ||
    effectivePanel === 'shortcuts'
  const isBottomDeckOpen = effectivePanel === 'virtual-keyboard' || effectivePanel === 'shortcuts'
  const effectiveDeckTab: MobileDeckTab =
    effectivePanel === 'virtual-keyboard' ? 'keyboard' : deckTab === 'keyboard' ? 'shortcuts' : deckTab

  useIsomorphicLayoutEffect(() => {
    syncXtermTextareaMobileLock(getXtermRef.current?.() ?? null, shouldLockXterm)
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
      if (keepAliveBoundaryRef.current?.isHidden() === true) return
      onActivePanelChangeRef.current?.('none')
      if (wasXtermLockedRef.current) {
        wasXtermLockedRef.current = false
        syncXtermTextareaMobileLock(getXtermRef.current?.() ?? null, false)
      }
      if (wasBottomDeckOpenRef.current) {
        wasBottomDeckOpenRef.current = false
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

  const sendModifiableSequence = useCallback(
    (rawSequence: string, direct = false): void => {
      if (disabled || rawSequence === '') return
      if (direct || !hasActiveMobileModifier(effectiveModifiersRef.current)) {
        sendSequenceRef.current(rawSequence)
        return
      }
      const encoded = applyMobileModifiersToInput(rawSequence, effectiveModifiersRef.current)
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
      repeatIntervalRef.current = setInterval(
        () => sendModifiableSequence(sequence, false),
        REPEAT_INTERVAL_MS,
      )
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
      updateModifiers({ ...effectiveModifiersRef.current, [mod]: nextMode })
    },
    [disabled, updateModifiers],
  )

  const handleRunKeybinding = useCallback(
    (binding: TerminalKeybinding, options?: { fromDeck?: boolean }): void => {
      if (disabled) return
      if (binding.target === 'sendbox') {
        insertSeqRef.current += 1
        setPendingSendBoxInsert({
          seq: insertSeqRef.current,
          text: extractKeybindingSendBoxText(binding),
        })
        setOpenDeck('none')
        setSendBoxOverride(true)
        setAutoFocusSendBox(true)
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
        setAutoFocusSendBox(false)
        setOpenDeck('none')
      }
    },
    [disabled, setSendBoxOverride, shortcutDeckPinned],
  )

  const handleRunDeckKeybinding = useCallback(
    (binding: TerminalKeybinding): void => handleRunKeybinding(binding, { fromDeck: true }),
    [handleRunKeybinding],
  )

  const deckPartitioned = useMemo(
    () =>
      partitionKeybindingsByProcess(prefs.keybindings, {
        activePresetId,
        activeProcess,
        foregroundCommand,
        processOverride,
      }),
    [prefs.keybindings, activePresetId, activeProcess, foregroundCommand, processOverride],
  )
  const orderedDeckKeybindings = deckPartitioned.recommended

  const handleConsumePendingSendBoxInsert = useCallback((seq: number): void => {
    setPendingSendBoxInsert((prev) => (prev?.seq === seq ? null : prev))
  }, [])

  useEffect(() => {
    if (autoFocusSendBox) setAutoFocusSendBox(false)
  }, [autoFocusSendBox])

  const togglePanel = (target: Exclude<MobileBottomPanel, 'none'>): void => {
    if (target === 'sendbox') {
      if (openDeck !== 'none') {
        setOpenDeck('none')
        setSendBoxOverride(true)
        setAutoFocusSendBox(true)
        return
      }
      const nextOpen = !sendBoxEnabled
      setAutoFocusSendBox(nextOpen)
      setSendBoxOverride(nextOpen)
      return
    }
    setAutoFocusSendBox(false)
    if (target === 'virtual-keyboard') {
      if (openDeck === 'virtual-keyboard') setOpenDeck('none')
      else {
        setDeckTab('keyboard')
        setOpenDeck('virtual-keyboard')
      }
      return
    }
    if (openDeck === 'shortcuts' || openDeck === 'virtual-keyboard') setOpenDeck('none')
    else {
      if (deckTab === 'keyboard') setDeckTab('shortcuts')
      setOpenDeck('shortcuts')
    }
  }

  const handleDeckTabChange = (nextTab: MobileDeckTab): void => {
    setDeckTab(nextTab)
    setOpenDeck(nextTab === 'keyboard' ? 'virtual-keyboard' : 'shortcuts')
  }

  const handleCloseDeck = useCallback((): void => {
    setAutoFocusSendBox(false)
    setOpenDeck('none')
  }, [])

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

  if (!isRendered) return null

  const renderToolbarItem = (item: ResolvedMobileToolbarItem): ReactNode => {
    if (item.specialAction) {
      if (item.specialAction === 'select') {
        return (
          <button
            key={item.id}
            type="button"
            className="term-keycap term-keycap--icon term-keycap--panel"
            disabled={!onOpenSelectMode}
            aria-label={t(TERMINAL_COPY.selectText)}
            data-testid="terminal-keybar-select-btn"
            {...NO_FOCUS}
            onClick={() => onOpenSelectMode?.()}
          >
            <HelmxIcon name="copy" size={14} />
          </button>
        )
      }
      const shortcutRunning = item.specialAction === 'shortcuts' && runningShortcutId !== null
      const deckActive = shortcutsOpen || vkOpen
      const spec =
        item.specialAction === 'sendbox'
          ? {
              active: sendBoxOpen,
              pressed: sendBoxOpen,
              label: t(TERMINAL_INPUT_COPY.toggleSendBox),
              testId: 'terminal-keybar-sendbox-toggle',
              icon: 'message-square' as HelmxIconName,
              size: 14,
              spin: false,
              panel: 'sendbox' as const,
            }
          : item.specialAction === 'keyboard'
            ? {
                active: vkOpen,
                pressed: vkOpen,
                label: t(TERMINAL_COPY.virtualKeyboard),
                testId: 'terminal-keybar-vk-toggle',
                icon: 'keyboard' as HelmxIconName,
                size: 15,
                spin: false,
                panel: 'virtual-keyboard' as const,
              }
            : {
                active: deckActive || shortcutRunning,
                pressed: deckActive,
                label: t(TERMINAL_INPUT_COPY.toggleShortcutDeck),
                testId: 'terminal-keybar-shortcuts-toggle',
                icon: (shortcutRunning && !deckActive ? 'loader' : 'zap') as HelmxIconName,
                size: 14,
                spin: shortcutRunning && !deckActive,
                panel: 'shortcuts' as const,
              }
      return (
        <button
          key={item.id}
          type="button"
          className={`term-keycap term-keycap--icon term-keycap--panel${spec.active ? ' term-keycap--active' : ''}`}
          aria-pressed={spec.pressed}
          aria-label={spec.label}
          data-running={shortcutRunning ? 'true' : undefined}
          data-testid={spec.testId}
          {...NO_FOCUS}
          onClick={() => togglePanel(spec.panel)}
        >
          <HelmxIcon
            name={spec.icon}
            size={spec.size}
            className={spec.spin ? 'term-shortcut-running-spin' : undefined}
          />
        </button>
      )
    }

    if (item.modifier) {
      const mod = item.modifier
      const modMode = effectiveModifiers[mod]
      return (
        <button
          key={item.id}
          type="button"
          disabled={disabled}
          aria-pressed={modMode !== 'off'}
          aria-label={modifierAriaLabel(item.label, modMode, t)}
          data-modifier-mode={modMode}
          {...(mod === 'ctrl' ? { 'data-ctrl-mode': modMode } : {})}
          data-testid={`terminal-keybar-${mod}`}
          className={`term-keycap term-keycap--mod${modMode === 'once' ? ' term-keycap--once' : modMode === 'locked' ? ' term-keycap--locked' : ''}`}
          {...NO_FOCUS}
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

    if (item.kind === 'keybinding' && item.keybinding) {
      const kb = item.keybinding
      return (
        <button
          key={item.id}
          type="button"
          disabled={disabled}
          className={`term-keycap term-keycap--macro${runningShortcutId === kb.id ? ' term-keycap--active' : ''}`}
          data-testid={`terminal-keybar-kb-${kb.id}`}
          {...NO_FOCUS}
          onClick={() => handleRunKeybinding(kb)}
        >
          <span>{item.label}</span>
        </button>
      )
    }

    const seq = item.sequence ?? ''
    const isIconKey = item.displayMode === 'icon' && item.icon !== undefined
    if (item.repeatable) {
      const ariaLabel = ARROW_ARIA_LABELS[item.id] ?? t(TERMINAL_INPUT_COPY.vkBackspace)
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
        {...NO_FOCUS}
        onClick={() => {
          if (disabled) return
          if (item.id === 'ctrl-c') runnerRef.current?.cancel()
          sendModifiableSequence(seq, Boolean(item.direct))
        }}
      >
        {isIconKey ? <HelmxIcon name={item.icon} size={14} /> : item.label}
      </button>
    )
  }

  return (
    <div
      className={`term-mobile-controls term-mobile-controls--${visibility}${hasDeckOpen ? ' term-mobile-controls--vk-open' : ''}${sendBoxOpen ? ' term-mobile-controls--sendbox-open' : ''}`}
      data-testid="terminal-mobile-controls"
      data-visibility={visibility}
      data-active-panel={effectivePanel}
      data-expanded={isGridExpanded ? 'true' : 'false'}
    >
      {sendBoxOpen ? (
        <SendBox
          mode="mobile"
          terminalId={terminalId}
          nodeId={nodeId}
          activePresetId={activePresetId}
          activeProcess={activeProcess}
          foregroundCommand={foregroundCommand}
          processOverride={processOverride}
          preferencesOverride={prefs}
          disabled={sendDisabled ?? disabled}
          onBlockedAttempt={onBlockedAttempt}
          getXterm={getXterm}
          onSendSequence={onSendSequence}
          onRunKeybinding={handleRunKeybinding}
          onOpenShortcutsManager={onOpenKeybindingManager}
          onSaveDraftAsMacro={onSaveDraftAsMacro}
          activeModifiers={effectiveModifiers}
          onModifierIntercept={onSendSequence}
          onConsumeOnceModifiers={consumeOnceModifiers}
          onClearModifiers={clearAllModifiers}
          onClose={() => {
            setAutoFocusSendBox(false)
            setSendBoxOverride(false)
          }}
          autoFocus={autoFocusSendBox}
          pendingInsert={pendingSendBoxInsert}
          onConsumePendingInsert={handleConsumePendingSendBoxInsert}
          onUploadAttachments={onUploadAttachments}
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
          {resolvedToolbarItems.map(renderToolbarItem)}
        </div>

        {showExpandToggle ? (
          <div className="term-mobile-keybar-aside">
            <button
              type="button"
              className="term-mobile-keybar-toggle"
              aria-expanded={isGridExpanded}
              aria-label={
                isGridExpanded ? t(TERMINAL_INPUT_COPY.keybarCollapse) : t(TERMINAL_INPUT_COPY.keybarExpand)
              }
              data-testid="terminal-keybar-collapse-toggle"
              {...NO_FOCUS}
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
          allKeybindings={prefs.keybindings}
          availableProcesses={deckPartitioned.availableProcesses}
          processContext={deckPartitioned.context}
          onProcessOverrideChange={onProcessOverrideChange}
          runningId={runningShortcutId}
          disabled={disabled}
          pinned={shortcutDeckPinned}
          onPinnedChange={setShortcutDeckPinned}
          onRunKeybinding={handleRunDeckKeybinding}
          onOpenManage={onOpenKeybindingManager}
          onOpenToolbarManager={onOpenToolbarManager}
          onClose={handleCloseDeck}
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
              onClose={handleCloseDeck}
            />
          }
        />
      ) : null}
    </div>
  )
}
