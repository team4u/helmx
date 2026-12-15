/**
 * Unified Mobile Terminal Dock (`MobileControls`) & Bottom Deck (`MobileShortcutDeck`).
 * Preserves 3-layer mutually exclusive panels (`none` | `sendbox` | `virtual-keyboard` | `shortcuts`),
 * 3-state modifiers (`off` -> `once` -> `locked`), repeatable keys, and `.xterm-helper-textarea` lock.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import {
  Button, EmptyState, HelmxIcon, IconButton, SegmentedControl, ToggleChip, ToggleChipGroup,
  useIsomorphicLayoutEffect, useKeepAliveBoundary, usePersistedState, type HelmxIconName, type LocalizedText,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TERMINAL_COPY, parsePersistedBoolean, type KeybarVisibilityOverride } from './types.ts'
import {
  INITIAL_MOBILE_MODIFIERS, MOBILE_DECK_CONTROL_KEYS, MOBILE_DECK_FN_KEYS, MOBILE_DECK_NAV_KEYS,
  MOBILE_DECK_SYMBOL_KEYS, MODIFIER_DOUBLE_TAP_MS, TERMINAL_INPUT_COPY,
  advanceMobileModifierMode, applyMobileModifiersToInput, consumeOneShotModifiers,
  createKeybindingRunner, extractKeybindingSendBoxText, formatKeybindingStepsSummary,
  hasActiveMobileModifier, isShortcutSummaryRedundant, parseMobileDeckTab,
  partitionKeybindingsByProcess, resolveMobileToolbarItem, syncXtermTextareaMobileLock,
  type KeybindingRunner, type MobileBottomPanel, type MobileDeckKeySpec, type MobileDeckTab,
  type MobileModifierMode, type MobileModifierName, type MobileModifierState,
  type ResolvedMobileToolbarItem, type ResolvedTerminalProcessContext, type TerminalKeybinding,
  type TerminalPreferencesDoc, type XtermSendBoxTarget,
} from './keybindings.ts'
import { NO_FOCUS_EVENT_HANDLERS, preventFocusEvent } from './mobile-helpers.ts'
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
  onOpenCreate?: () => void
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
  { id: 'ctrl', label: 'Ctrl' }, { id: 'alt', label: 'Alt' }, { id: 'shift', label: 'Shift' },
]
const DECK_FN_CORE_KEYS: readonly MobileDeckKeySpec[] = [
  { id: 'esc', label: 'Esc', sequence: '\x1b' }, { id: 'tab', label: 'Tab', sequence: '\t' }, { id: 'enter', label: '↵', sequence: '\r' },
]
const DECK_FN_STATIC_ROWS: readonly { rowClass: string; extraClass?: string; keys: readonly MobileDeckKeySpec[] }[] = [
  { rowClass: 'term-deck-fn-row--6', extraClass: 'term-deck-fn-key--ctrl', keys: MOBILE_DECK_CONTROL_KEYS },
  { rowClass: 'term-deck-fn-row--6', keys: MOBILE_DECK_NAV_KEYS },
  { rowClass: 'term-deck-fn-row--6', extraClass: 'term-deck-fn-key--subtle', keys: MOBILE_DECK_FN_KEYS.slice(0, 6) },
  { rowClass: 'term-deck-fn-row--6', extraClass: 'term-deck-fn-key--subtle', keys: MOBILE_DECK_FN_KEYS.slice(6) },
  { rowClass: 'term-deck-fn-row--12', extraClass: 'term-deck-fn-key--sym', keys: MOBILE_DECK_SYMBOL_KEYS },
]
const ARROW_ARIA_LABELS: Readonly<Record<string, string>> = { 'arrow-left': 'Left', 'arrow-down': 'Down', 'arrow-up': 'Up', 'arrow-right': 'Right' }
const NO_FOCUS_PTR = { onPointerDown: preventFocusEvent, onMouseDown: preventFocusEvent } as const

type MobileOverlayDeck = 'none' | 'shortcuts' | 'virtual-keyboard'

function modAria(label: string, mode: MobileModifierMode, t: (e: LocalizedText) => string): string {
  if (mode === 'locked') return label === 'Ctrl' ? t(TERMINAL_INPUT_COPY.ctrlLocked) : `${label} ${t(TERMINAL_INPUT_COPY.modifierLockedSuffix)}`
  return mode === 'once' ? `${label} ${t(TERMINAL_INPUT_COPY.modifierOnceSuffix)}` : label
}

const renderModInd = (mode: MobileModifierMode): ReactNode =>
  mode === 'once' ? <span className="term-keycap-once-dot" aria-hidden="true" />
    : mode === 'locked' ? <span className="term-keycap-lock-bar" aria-hidden="true" /> : null

const parsePersistedSendBoxOverride = (raw: unknown): boolean | null | undefined =>
  typeof raw === 'boolean' || raw === null ? raw : undefined

export function MobileShortcutDeck({
  keybindings, allKeybindings, availableProcesses = [], processContext, onProcessOverrideChange,
  runningId, disabled = false, pinned = false, onPinnedChange, onRunKeybinding,
  onOpenCreate, onOpenManage, onOpenToolbarManager, onClose, activeTab = 'shortcuts',
  onTabChange, onSendDeckKey, modifiers, onModifierTap, keyboardSlot,
}: MobileShortcutDeckProps): ReactNode {
  const t = usePluginTranslator()
  const [showAll, setShowAll] = useState(false)
  const displayed = showAll && allKeybindings !== undefined ? allKeybindings : keybindings
  const autoLabel = processContext?.detectedProcess ? `${t(TERMINAL_INPUT_COPY.kbProcessAutoChip)} (${processContext.detectedProcess})` : t(TERMINAL_INPUT_COPY.kbProcessAutoChip)

  const renderFnKey = (spec: MobileDeckKeySpec, extraClass?: string): ReactNode => (
    <button key={spec.id} type="button" disabled={disabled} className={`term-deck-fn-key${extraClass ? ` ${extraClass}` : ''}`} data-testid={`terminal-deck-fn-${spec.id}`} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => onSendDeckKey?.(spec.sequence, spec.direct)}>
      {spec.label}
    </button>
  )

  return (
    <div className="term-shortcut-deck" role="region" aria-label={t(TERMINAL_INPUT_COPY.shortcutDeckTitle)} data-testid="terminal-mobile-shortcut-deck" data-deck-tab={activeTab} onMouseDown={preventFocusEvent}>
      <div className="term-shortcut-deck-header">
        {onTabChange !== undefined ? (
          <SegmentedControl<MobileDeckTab>
            size="sm" value={activeTab} onValueChange={onTabChange} className="term-deck-tabs"
            items={[
              { value: 'shortcuts', label: t(TERMINAL_INPUT_COPY.deckTabShortcuts) },
              { value: 'fn', label: t(TERMINAL_INPUT_COPY.deckTabFn) },
              { value: 'keyboard', label: t(TERMINAL_INPUT_COPY.deckTabKeyboard) },
            ]}
          />
        ) : (
          <div className="flex-row-sm term-shortcut-deck-title">
            <HelmxIcon name="zap" size={14} /><span>{t(TERMINAL_INPUT_COPY.shortcutDeckTitle)}</span><span className="mono text-muted">({displayed.length})</span>
          </div>
        )}
        <div className="flex-row-sm shrink-0">
          {activeTab === 'shortcuts' && onOpenCreate ? <IconButton variant="ghost" size="xs" icon="plus" label={t(TERMINAL_INPUT_COPY.kbNewButton)} data-testid="terminal-shortcut-deck-create" {...NO_FOCUS_PTR} onClick={onOpenCreate} /> : null}
          {activeTab === 'shortcuts' && onPinnedChange ? (
            <IconButton variant={pinned ? 'secondary' : 'ghost'} size="xs" icon="pin" active={pinned} aria-pressed={pinned} label={pinned ? t(TERMINAL_INPUT_COPY.shortcutDeckUnpin) : t(TERMINAL_INPUT_COPY.shortcutDeckPin)} data-testid="terminal-shortcut-deck-pin" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => onPinnedChange(!pinned)} />
          ) : null}
          {activeTab === 'shortcuts' && onOpenManage ? (
            <IconButton variant="ghost" size="xs" icon="sliders" label={t(TERMINAL_INPUT_COPY.shortcutDeckManage)} data-testid="terminal-shortcut-deck-manage" {...NO_FOCUS_PTR} onClick={onOpenManage} />
          ) : activeTab !== 'shortcuts' && (onOpenToolbarManager ?? onOpenManage) ? (
            <IconButton variant="ghost" size="xs" icon="sliders" label={t(TERMINAL_INPUT_COPY.manageToolbar)} data-testid="terminal-deck-customize-keybar" {...NO_FOCUS_PTR} onClick={onOpenToolbarManager ?? onOpenManage} />
          ) : null}
          <IconButton variant="ghost" size="xs" icon="chevron-down" label={t(TERMINAL_INPUT_COPY.shortcutDeckClose)} data-testid="terminal-shortcut-deck-close" {...NO_FOCUS_PTR} onClick={onClose} />
        </div>
      </div>

      {activeTab === 'keyboard' && keyboardSlot !== undefined ? (
        <div className="term-shortcut-deck-vk-body" data-testid="terminal-deck-keyboard-panel">{keyboardSlot}</div>
      ) : activeTab === 'fn' ? (
        <div className="term-shortcut-deck-body term-deck-fn-body" data-testid="terminal-deck-fn-panel">
          {modifiers && onModifierTap ? (
            <div className="term-deck-fn-row term-deck-fn-row--6">
              {DECK_FN_MODIFIERS.map((entry) => {
                const mode = modifiers[entry.id]
                return (
                  <button key={entry.id} type="button" disabled={disabled} aria-pressed={mode !== 'off'} aria-label={modAria(entry.label, mode, t)} data-modifier-mode={mode} data-testid={`terminal-deck-fn-mod-${entry.id}`} className={`term-deck-fn-key term-deck-fn-key--mod${mode !== 'off' ? ` term-deck-fn-key--${mode}` : ''}`} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => onModifierTap(entry.id)}>
                    <span>{entry.label}</span>{renderModInd(mode)}
                  </button>
                )
              })}
              {DECK_FN_CORE_KEYS.map((s) => renderFnKey(s))}
            </div>
          ) : null}
          {DECK_FN_STATIC_ROWS.map((row, idx) => (
            <div key={idx} className={`term-deck-fn-row ${row.rowClass}`}>{row.keys.map((s) => renderFnKey(s, row.extraClass))}</div>
          ))}
        </div>
      ) : (
        <div className="term-shortcut-deck-body">
          {availableProcesses.length > 0 ? (
            <div className="term-process-scope-bar term-process-scope-bar--deck" data-testid="terminal-mobile-process-switcher" onMouseDown={preventFocusEvent}>
              <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)}>
                <ToggleChip size="xs" selected={!showAll && (processContext?.mode ?? 'auto') === 'auto'} data-testid="terminal-mobile-process-chip-auto" onClick={() => { setShowAll(false); onProcessOverrideChange?.(null) }}>{autoLabel}</ToggleChip>
                {availableProcesses.map((proc) => (
                  <ToggleChip key={proc} size="xs" mono selected={!showAll && processContext?.mode === 'manual' && processContext.effectiveProcess === proc} data-testid={`terminal-mobile-process-chip-${proc}`} onClick={() => { setShowAll(false); onProcessOverrideChange?.(proc) }}>{proc}</ToggleChip>
                ))}
                <ToggleChip size="xs" selected={showAll} data-testid="terminal-mobile-process-chip-all" onClick={() => setShowAll(true)}>{t(TERMINAL_INPUT_COPY.kbProcessAllChip)}</ToggleChip>
              </ToggleChipGroup>
            </div>
          ) : null}
          {displayed.length === 0 ? (
            <EmptyState compact icon="zap" title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)} action={onOpenManage ? <Button variant="secondary" size="xs" onClick={onOpenManage}>{t(TERMINAL_INPUT_COPY.shortcutDeckManage)}</Button> : undefined} />
          ) : (
            <div className="term-shortcut-deck-grid" data-testid="terminal-shortcut-deck-grid">
              {displayed.map((kb) => {
                const isRunning = runningId === kb.id
                const summary = formatKeybindingStepsSummary(kb.steps)
                return (
                  <button key={kb.id} type="button" disabled={disabled} title={isShortcutSummaryRedundant(kb.label, summary) ? kb.label : `${kb.label} — ${summary}`} className={`term-shortcut-deck-item${isRunning ? ' term-shortcut-deck-item--running' : ''}`} data-testid={`terminal-shortcut-deck-item-${kb.id}`} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => onRunKeybinding(kb)}>
                    {isRunning ? <HelmxIcon name="loader" size={12} className="term-shortcut-running-spin shrink-0" /> : null}
                    <span className="truncate">{kb.label}</span>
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
  onOpenKeybindingCreate?: () => void
  onSaveDraftAsMacro?: (text: string, process?: string) => void
  onUploadAttachments?: (files: readonly File[]) => Promise<readonly string[]>
}

export function MobileControls(props: MobileControlsProps): ReactNode {
  const {
    disabled = false, sendDisabled, onBlockedAttempt, visibility = 'auto', isVisible = true,
    defaultSendBoxOpen = true, onSendSequence, onOpenSelectMode, modifiers: modifiersProp,
    onModifiersChange, terminalId, nodeId, activePresetId, activeProcess, foregroundCommand,
    processOverride = null, onProcessOverrideChange, getXterm, onPanelOpenChange, onActivePanelChange,
    preferences: preferencesProp, onOpenToolbarManager, onOpenKeybindingManager, onOpenKeybindingCreate,
    onSaveDraftAsMacro, onUploadAttachments,
  } = props

  const t = usePluginTranslator()
  const keepAliveBoundary = useKeepAliveBoundary()
  const prefs = useTerminalPreferences(preferencesProp)

  const [sendBoxOverride, setSendBoxOverride] = usePersistedState<boolean | null>('mobile-sendbox-enabled', null, { tier: 'session', scopeKey: terminalId ? `term:${terminalId}` : undefined, parse: parsePersistedSendBoxOverride })
  const [openDeck, setOpenDeck] = useState<MobileOverlayDeck>('none')
  const [deckTab, setDeckTab] = usePersistedState<MobileDeckTab>('mobile-deck-tab', 'shortcuts', { tier: 'session', parse: parseMobileDeckTab })
  const [toolbarExpanded, setToolbarExpanded] = usePersistedState<boolean>('mobile-toolbar-expanded', true, { tier: 'local', parse: parsePersistedBoolean })
  const [shortcutDeckPinned, setShortcutDeckPinned] = usePersistedState<boolean>('mobile-shortcut-deck-pinned', false, { tier: 'local', parse: parsePersistedBoolean })
  const [internalModifiers, setInternalModifiers] = useState<MobileModifierState>(INITIAL_MOBILE_MODIFIERS)
  const [runningShortcutId, setRunningShortcutId] = useState<string | null>(null)
  const [autoFocusSendBox, setAutoFocusSendBox] = useState(false)
  const [pendingSendBoxInsert, setPendingSendBoxInsert] = useState<{ seq: number; text: string } | null>(null)
  const [stripOverflow, setStripOverflow] = useState({ left: false, right: false })

  const effectiveModifiers = modifiersProp ?? internalModifiers
  const refs = useRef({ keepAliveBoundary, effectiveModifiers, onSendSequence, getXterm, onPanelOpenChange, onActivePanelChange })
  refs.current = { keepAliveBoundary, effectiveModifiers, onSendSequence, getXterm, onPanelOpenChange, onActivePanelChange }

  const insertSeqRef = useRef(0)
  const keysStripRef = useRef<HTMLDivElement | null>(null)
  const wasXtermLockedRef = useRef(false)
  const wasBottomDeckOpenRef = useRef(false)
  const lastModTapAtRef = useRef<Record<MobileModifierName, number>>({ ctrl: 0, alt: 0, shift: 0 })
  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (runnerRef.current === null) runnerRef.current = createKeybindingRunner((seq) => refs.current.onSendSequence(seq), { onStateChange: setRunningShortcutId })
  const repeatRef = useRef<{ delay: ReturnType<typeof setTimeout> | null; interval: ReturnType<typeof setInterval> | null; start: { pointerId: number; x: number; y: number } | null; didRepeat: boolean }>({ delay: null, interval: null, start: null, didRepeat: false })

  const stopRepeat = useCallback((): void => {
    const r = repeatRef.current
    if (r.delay !== null) { clearTimeout(r.delay); r.delay = null }
    if (r.interval !== null) { clearInterval(r.interval); r.interval = null }
    r.start = null
  }, [])

  useEffect(() => () => { runnerRef.current?.cancel(); stopRepeat() }, [stopRepeat])
  useEffect(() => { if (disabled) { runnerRef.current?.cancel(); stopRepeat() } }, [disabled, stopRepeat])

  const prevTerminalIdRef = useRef(terminalId)
  useEffect(() => {
    if (prevTerminalIdRef.current === terminalId) return
    prevTerminalIdRef.current = terminalId
    setOpenDeck('none'); setAutoFocusSendBox(false); setPendingSendBoxInsert(null)
  }, [terminalId])

  const updateModifiers = useCallback((next: MobileModifierState): void => {
    refs.current.effectiveModifiers = next
    if (modifiersProp === undefined) setInternalModifiers(next)
    onModifiersChange?.(next)
  }, [modifiersProp, onModifiersChange])

  const consumeOnceModifiers = useCallback((): void => {
    const cur = refs.current.effectiveModifiers, next = consumeOneShotModifiers(cur)
    if (next !== cur) updateModifiers(next)
  }, [updateModifiers])

  const clearAllModifiers = useCallback((): void => {
    if (hasActiveMobileModifier(refs.current.effectiveModifiers)) updateModifiers(INITIAL_MOBILE_MODIFIERS)
  }, [updateModifiers])

  const sendBoxEnabled = sendBoxOverride ?? defaultSendBoxOpen
  const isRendered = visibility !== 'hide' && isVisible
  const effectivePanel: MobileBottomPanel = !isRendered ? 'none' : openDeck !== 'none' ? openDeck : sendBoxEnabled ? 'sendbox' : 'none'
  const shouldLockXterm = effectivePanel !== 'none'
  const isBottomDeckOpen = effectivePanel === 'virtual-keyboard' || effectivePanel === 'shortcuts'
  const effectiveDeckTab: MobileDeckTab = effectivePanel === 'virtual-keyboard' ? 'keyboard' : deckTab === 'keyboard' ? 'shortcuts' : deckTab

  useIsomorphicLayoutEffect(() => { syncXtermTextareaMobileLock(refs.current.getXterm?.() ?? null, shouldLockXterm); wasXtermLockedRef.current = shouldLockXterm }, [shouldLockXterm])
  useIsomorphicLayoutEffect(() => {
    if (isBottomDeckOpen !== wasBottomDeckOpenRef.current) { wasBottomDeckOpenRef.current = isBottomDeckOpen; refs.current.onPanelOpenChange?.(isBottomDeckOpen) }
  }, [isBottomDeckOpen])
  useIsomorphicLayoutEffect(() => { refs.current.onActivePanelChange?.(effectivePanel) }, [effectivePanel])
  useIsomorphicLayoutEffect(() => () => {
    if (refs.current.keepAliveBoundary?.isHidden() === true) return
    refs.current.onActivePanelChange?.('none')
    if (wasXtermLockedRef.current) { wasXtermLockedRef.current = false; syncXtermTextareaMobileLock(refs.current.getXterm?.() ?? null, false) }
    if (wasBottomDeckOpenRef.current) { wasBottomDeckOpenRef.current = false; refs.current.onPanelOpenChange?.(false) }
  }, [])

  const sendModifiableSequence = useCallback((rawSeq: string, direct = false): void => {
    if (disabled || !rawSeq) return
    if (direct || !hasActiveMobileModifier(refs.current.effectiveModifiers)) { refs.current.onSendSequence(rawSeq); return }
    const encoded = applyMobileModifiersToInput(rawSeq, refs.current.effectiveModifiers)
    consumeOnceModifiers()
    refs.current.onSendSequence(encoded)
  }, [disabled, consumeOnceModifiers])

  const startKeyRepeat = (e: PointerEvent<HTMLButtonElement>, sequence: string): void => {
    e.preventDefault()
    if (disabled) return
    stopRepeat()
    const r = repeatRef.current
    r.didRepeat = false
    r.start = { pointerId: e.pointerId, x: e.clientX, y: e.clientY }
    r.delay = setTimeout(() => {
      r.delay = null
      if (!r.start) return
      r.didRepeat = true
      sendModifiableSequence(sequence, false)
      r.interval = setInterval(() => sendModifiableSequence(sequence, false), 75)
    }, 350)
  }

  const handleModifierTap = useCallback((mod: MobileModifierName): void => {
    if (disabled) return
    const now = Date.now(), prev = refs.current.effectiveModifiers[mod]
    const nextMode = advanceMobileModifierMode(prev, prev === 'once' && now - lastModTapAtRef.current[mod] <= MODIFIER_DOUBLE_TAP_MS)
    lastModTapAtRef.current[mod] = nextMode === 'once' ? now : 0
    updateModifiers({ ...refs.current.effectiveModifiers, [mod]: nextMode })
  }, [disabled, updateModifiers])

  const handleRunKeybinding = useCallback((binding: TerminalKeybinding, options?: { fromDeck?: boolean }): void => {
    if (disabled) return
    if (binding.target === 'sendbox') {
      setPendingSendBoxInsert({ seq: ++insertSeqRef.current, text: extractKeybindingSendBoxText(binding) })
      setOpenDeck('none'); setSendBoxOverride(true); setAutoFocusSendBox(true)
      return
    }
    const runner = runnerRef.current
    if (!runner) return
    if (runner.activeId() === binding.id) { runner.cancel(); return }
    void runner.run(binding)
    if (options?.fromDeck && !shortcutDeckPinned) { setAutoFocusSendBox(false); setOpenDeck('none') }
  }, [disabled, setSendBoxOverride, shortcutDeckPinned])

  const handleRunDeckKeybinding = useCallback((b: TerminalKeybinding) => handleRunKeybinding(b, { fromDeck: true }), [handleRunKeybinding])
  const handleConsumePendingInsert = useCallback((seq: number) => setPendingSendBoxInsert((p) => (p?.seq === seq ? null : p)), [])
  const handleCloseDeck = useCallback(() => { setAutoFocusSendBox(false); setOpenDeck('none') }, [])
  useEffect(() => { if (autoFocusSendBox) setAutoFocusSendBox(false) }, [autoFocusSendBox])

  const togglePanel = (target: Exclude<MobileBottomPanel, 'none'>): void => {
    if (target === 'sendbox') {
      if (openDeck !== 'none') { setOpenDeck('none'); setSendBoxOverride(true); setAutoFocusSendBox(true); return }
      const next = !sendBoxEnabled
      setAutoFocusSendBox(next); setSendBoxOverride(next)
      return
    }
    setAutoFocusSendBox(false)
    if (target === 'virtual-keyboard') {
      if (openDeck === 'virtual-keyboard') setOpenDeck('none')
      else { setDeckTab('keyboard'); setOpenDeck('virtual-keyboard') }
    } else if (openDeck === 'shortcuts' || openDeck === 'virtual-keyboard') {
      setOpenDeck('none')
    } else {
      if (deckTab === 'keyboard') setDeckTab('shortcuts')
      setOpenDeck('shortcuts')
    }
  }

  const deckPartitioned = useMemo(() => partitionKeybindingsByProcess(prefs.keybindings, { activePresetId, activeProcess, foregroundCommand, processOverride }), [prefs.keybindings, activePresetId, activeProcess, foregroundCommand, processOverride])
  const resolvedToolbarItems = useMemo<ResolvedMobileToolbarItem[]>(() => prefs.mobileToolbarIds.map((id) => resolveMobileToolbarItem(id, prefs.keybindings)).filter((x): x is ResolvedMobileToolbarItem => x !== null), [prefs.mobileToolbarIds, prefs.keybindings])

  const sendBoxOpen = effectivePanel === 'sendbox'
  const vkOpen = effectivePanel === 'virtual-keyboard'
  const shortcutsOpen = effectivePanel === 'shortcuts'
  const hasDeckOpen = vkOpen || shortcutsOpen

  useEffect(() => {
    const el = keysStripRef.current
    if (!el || toolbarExpanded) { setStripOverflow((p) => (p.left || p.right ? { left: false, right: false } : p)); return }
    const sync = (): void => {
      const left = el.scrollLeft > 2, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
      setStripOverflow((p) => (p.left === left && p.right === right ? p : { left, right }))
    }
    sync()
    el.addEventListener('scroll', sync, { passive: true })
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null
    ro?.observe(el)
    return () => { el.removeEventListener('scroll', sync); ro?.disconnect() }
  }, [toolbarExpanded, resolvedToolbarItems.length, visibility])

  if (!isRendered) return null

  const renderToolbarItem = (item: ResolvedMobileToolbarItem): ReactNode => {
    if (item.specialAction) {
      if (item.specialAction === 'select') {
        return <button key={item.id} type="button" className="term-keycap term-keycap--icon term-keycap--panel" disabled={!onOpenSelectMode} aria-label={t(TERMINAL_COPY.selectText)} data-testid="terminal-keybar-select-btn" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => onOpenSelectMode?.()}><HelmxIcon name="copy" size={14} /></button>
      }
      const running = item.specialAction === 'shortcuts' && runningShortcutId !== null
      const deckActive = shortcutsOpen || vkOpen
      const spec = item.specialAction === 'sendbox'
        ? { active: sendBoxOpen, pressed: sendBoxOpen, label: t(TERMINAL_INPUT_COPY.toggleSendBox), testId: 'terminal-keybar-sendbox-toggle', icon: 'message-square' as HelmxIconName, size: 14, spin: false, panel: 'sendbox' as const }
        : item.specialAction === 'keyboard'
          ? { active: vkOpen, pressed: vkOpen, label: t(TERMINAL_COPY.virtualKeyboard), testId: 'terminal-keybar-vk-toggle', icon: 'keyboard' as HelmxIconName, size: 15, spin: false, panel: 'virtual-keyboard' as const }
          : { active: deckActive || running, pressed: deckActive, label: t(TERMINAL_INPUT_COPY.toggleShortcutDeck), testId: 'terminal-keybar-shortcuts-toggle', icon: (running && !deckActive ? 'loader' : 'zap') as HelmxIconName, size: 14, spin: running && !deckActive, panel: 'shortcuts' as const }
      return (
        <button key={item.id} type="button" className={`term-keycap term-keycap--icon term-keycap--panel${spec.active ? ' term-keycap--active' : ''}`} aria-pressed={spec.pressed} aria-label={spec.label} data-running={running ? 'true' : undefined} data-testid={spec.testId} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => togglePanel(spec.panel)}>
          <HelmxIcon name={spec.icon} size={spec.size} className={spec.spin ? 'term-shortcut-running-spin' : undefined} />
        </button>
      )
    }
    if (item.modifier) {
      const mod = item.modifier, mode = effectiveModifiers[mod]
      return (
        <button key={item.id} type="button" disabled={disabled} aria-pressed={mode !== 'off'} aria-label={modAria(item.label, mode, t)} data-modifier-mode={mode} {...(mod === 'ctrl' ? { 'data-ctrl-mode': mode } : {})} data-testid={`terminal-keybar-${mod}`} className={`term-keycap term-keycap--mod${mode !== 'off' ? ` term-keycap--${mode}` : ''}`} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => handleModifierTap(mod)}>
          <span>{item.label}</span>{renderModInd(mode)}
        </button>
      )
    }
    if (item.kind === 'keybinding' && item.keybinding) {
      const kb = item.keybinding
      return (
        <button key={item.id} type="button" disabled={disabled} className={`term-keycap term-keycap--macro${runningShortcutId === kb.id ? ' term-keycap--active' : ''}`} data-testid={`terminal-keybar-kb-${kb.id}`} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => handleRunKeybinding(kb)}>
          <span>{item.label}</span>
        </button>
      )
    }
    const seq = item.sequence ?? '', isIcon = item.displayMode === 'icon' && item.icon !== undefined
    const content = isIcon ? <HelmxIcon name={item.icon!} size={14} /> : item.label
    if (item.repeatable) {
      const aria = ARROW_ARIA_LABELS[item.id] ?? t(TERMINAL_INPUT_COPY.vkBackspace)
      return (
        <button
          key={item.id} type="button" disabled={disabled} aria-label={aria} title={aria} className={`term-keycap${isIcon ? ' term-keycap--icon' : ''}`}
          onPointerDown={(e) => startKeyRepeat(e, seq)}
          onPointerMove={(e) => { const s = repeatRef.current.start; if (s && s.pointerId === e.pointerId && (Math.abs(e.clientX - s.x) > 12 || Math.abs(e.clientY - s.y) > 12)) stopRepeat() }}
          onPointerUp={stopRepeat} onPointerCancel={stopRepeat} onPointerLeave={stopRepeat} onMouseDown={preventFocusEvent} onTouchStart={preventFocusEvent}
          onClick={() => { if (disabled) return; if (repeatRef.current.didRepeat) { repeatRef.current.didRepeat = false; return } sendModifiableSequence(seq, false) }}
        >
          {content}
        </button>
      )
    }
    const aria = item.id === 'ctrl-c' ? 'Ctrl+C' : item.id === 'enter' ? t(TERMINAL_INPUT_COPY.vkEnter) : isIcon ? item.label : undefined
    return (
      <button key={item.id} type="button" disabled={disabled} aria-label={aria} title={aria} className={`term-keycap${isIcon ? ' term-keycap--icon' : ''}${item.id === 'ctrl-c' ? ' term-keycap--interrupt' : ''}`} {...NO_FOCUS_EVENT_HANDLERS} onClick={() => { if (disabled) return; if (item.id === 'ctrl-c') runnerRef.current?.cancel(); sendModifiableSequence(seq, Boolean(item.direct)) }}>
        {content}
      </button>
    )
  }

  return (
    <div className={`term-mobile-controls term-mobile-controls--${visibility}${hasDeckOpen ? ' term-mobile-controls--vk-open' : ''}${sendBoxOpen ? ' term-mobile-controls--sendbox-open' : ''}`} data-testid="terminal-mobile-controls" data-visibility={visibility} data-active-panel={effectivePanel} data-expanded={toolbarExpanded ? 'true' : 'false'}>
      {sendBoxOpen ? (
        <SendBox
          mode="mobile" terminalId={terminalId} nodeId={nodeId} activePresetId={activePresetId} activeProcess={activeProcess}
          foregroundCommand={foregroundCommand} processOverride={processOverride} preferencesOverride={prefs}
          disabled={sendDisabled ?? disabled} onBlockedAttempt={onBlockedAttempt} getXterm={getXterm}
          onSendSequence={onSendSequence} onRunKeybinding={handleRunKeybinding} onOpenShortcutsManager={onOpenKeybindingManager}
          onSaveDraftAsMacro={onSaveDraftAsMacro} activeModifiers={effectiveModifiers} onModifierIntercept={onSendSequence}
          onConsumeOnceModifiers={consumeOnceModifiers} onClearModifiers={clearAllModifiers}
          onClose={() => { setAutoFocusSendBox(false); setSendBoxOverride(false) }}
          autoFocus={autoFocusSendBox} pendingInsert={pendingSendBoxInsert} onConsumePendingInsert={handleConsumePendingInsert}
          onUploadAttachments={onUploadAttachments}
        />
      ) : null}

      <div className={`term-mobile-keybar${toolbarExpanded ? ' term-mobile-keybar--expanded' : ' term-mobile-keybar--collapsed'}`} role="toolbar" tabIndex={-1} aria-label={t(TERMINAL_INPUT_COPY.keybarLabel)} onMouseDown={preventFocusEvent}>
        <div ref={keysStripRef} className={`term-mobile-keybar-keys ${toolbarExpanded ? 'term-mobile-keybar-keys--grid' : 'term-mobile-keybar-keys--scroll'}`} data-overflow-left={!toolbarExpanded && stripOverflow.left ? 'true' : undefined} data-overflow-right={!toolbarExpanded && stripOverflow.right ? 'true' : undefined} data-testid="terminal-mobile-keybar-keys">
          {resolvedToolbarItems.map(renderToolbarItem)}
        </div>
        {resolvedToolbarItems.length > 7 ? (
          <div className="term-mobile-keybar-aside">
            <button type="button" className="term-mobile-keybar-toggle" aria-expanded={toolbarExpanded} aria-label={toolbarExpanded ? t(TERMINAL_INPUT_COPY.keybarCollapse) : t(TERMINAL_INPUT_COPY.keybarExpand)} data-testid="terminal-keybar-collapse-toggle" {...NO_FOCUS_EVENT_HANDLERS} onClick={() => setToolbarExpanded((p) => !p)}>
              <HelmxIcon name={toolbarExpanded ? 'chevron-down' : 'chevron-up'} size={14} />
            </button>
          </div>
        ) : null}
      </div>

      {hasDeckOpen ? (
        <MobileShortcutDeck
          keybindings={deckPartitioned.recommended} allKeybindings={prefs.keybindings} availableProcesses={deckPartitioned.availableProcesses}
          processContext={deckPartitioned.context} onProcessOverrideChange={onProcessOverrideChange} runningId={runningShortcutId}
          disabled={disabled} pinned={shortcutDeckPinned} onPinnedChange={setShortcutDeckPinned}
          onRunKeybinding={handleRunDeckKeybinding} onOpenCreate={onOpenKeybindingCreate} onOpenManage={onOpenKeybindingManager}
          onOpenToolbarManager={onOpenToolbarManager} onClose={handleCloseDeck} activeTab={effectiveDeckTab}
          onTabChange={(nextTab) => { setDeckTab(nextTab); setOpenDeck(nextTab === 'keyboard' ? 'virtual-keyboard' : 'shortcuts') }}
          modifiers={effectiveModifiers} onModifierTap={handleModifierTap}
          onSendDeckKey={(seq, direct) => { if (seq === '\x03') runnerRef.current?.cancel(); sendModifiableSequence(seq, Boolean(direct)) }}
          keyboardSlot={
            <MobileVirtualKeyboard
              embedded disabled={disabled} modifiers={effectiveModifiers} onModifierTap={handleModifierTap}
              onConsumeModifiers={consumeOnceModifiers} onInput={onSendSequence}
              onBackspace={() => sendModifiableSequence('\x7f', false)} onEnter={() => sendModifiableSequence('\r', false)} onClose={handleCloseDeck}
            />
          }
        />
      ) : null}
    </div>
  )
}
