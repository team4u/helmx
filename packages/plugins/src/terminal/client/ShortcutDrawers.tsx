/**
 * Unified Shortcuts & Mobile Keybar Manager (`TerminalShortcutsDrawer`),
 * Desktop Shortcut Popover (`DesktopShortcutPopover`), and pinned `DesktopMacroStrip`.
 * Editor/list/keybar bodies are factored into `ShortcutEditorList.tsx`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react'
import {
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  EmptyState,
  HelmxIcon,
  IconButton,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverPortal,
  PopoverTrigger,
  SearchBox,
  Stack,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  ToggleChip,
  ToggleChipGroup,
  formatShortcutDisplay,
  isImeComposingEvent,
  useListKeyboardNav,
  usePersistedState,
  useScreenTabHost,
  type HelmxIconName,
} from '@helmx/ui'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { formatErrorMessage, type TerminalPreset } from './types.ts'
import {
  DEFAULT_AGENT_KEYBINDINGS,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  MAX_KEYBINDING_STEPS,
  TERMINAL_INPUT_COPY,
  buildMacroStepsFromChord,
  buildMacroStepsFromCommand,
  clampDelayMs,
  collectConfiguredProcessScopes,
  createKeybindingRunner,
  extractKeybindingSendBoxText,
  formatKeybindingStepsSummary,
  inferMacroEditorDraft,
  isShortcutSummaryRedundant,
  keyboardEventToKeyStep,
  normalizeProcessScope,
  parseDesktopShortcutPinned,
  partitionKeybindingsByProcess,
  resolveShortcutIcon,
  suggestMacroLabel,
  type KeybindingQuickTemplate,
  type KeybindingRunner,
  type MacroChordDraft,
  type MacroCommandDraft,
  type MacroEditorMode,
  type TerminalKeybinding,
  type TerminalKeybindingStep,
  type TerminalKeybindingTarget,
  type TerminalPreferencesDoc,
} from './keybindings.ts'
import { useTerminalPreferences } from './live-docs.ts'
import { isTerminalElementVisible } from './parse-helpers.ts'
import { MacroEditorForm, MacroListView, MobileKeybarEditor } from './ShortcutEditorList.tsx'

export type TerminalShortcutsDrawerTab = 'macros' | 'keybar'

function isEditableTarget(el: Element | null): boolean {
  if (!el) return false
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return true
  return el instanceof HTMLElement && el.isContentEditable
}

function moveArrayItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return [...list]
  const next = [...list]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  return next
}

function matchesShortcutQuery(kb: TerminalKeybinding, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') return true
  return (
    kb.label.toLowerCase().includes(q) ||
    kb.id.toLowerCase().includes(q) ||
    (kb.processes?.some((p) => p.toLowerCase().includes(q)) ?? false) ||
    formatKeybindingStepsSummary(kb.steps).toLowerCase().includes(q)
  )
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i])
}

function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

function useKeybindingRunnerState(
  onSendSequence: (seq: string) => void,
  disabled: boolean,
): { runningId: string | null; runnerRef: MutableRefObject<KeybindingRunner | null> } {
  const [runningId, setRunningId] = useState<string | null>(null)
  const sendRef = useRef(onSendSequence)
  sendRef.current = onSendSequence
  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (runnerRef.current === null) {
    runnerRef.current = createKeybindingRunner((seq) => sendRef.current(seq), {
      onStateChange: setRunningId,
    })
  }
  useEffect(() => () => runnerRef.current?.cancel(), [])
  useEffect(() => {
    if (disabled) runnerRef.current?.cancel()
  }, [disabled])
  return { runningId, runnerRef }
}

// ---------------------------------------------------------------------------
// DesktopShortcutPopover & DesktopMacroStrip
// ---------------------------------------------------------------------------

export interface DesktopShortcutPopoverProps {
  disabled?: boolean
  className?: string
  open?: boolean
  onOpenChange?: (next: boolean) => void
  activePresetId?: string
  activeProcess?: string
  foregroundCommand?: string
  processOverride?: string | null
  onProcessOverrideChange?: (next: string | null) => void
  onSendSequence: (sequence: string) => void
  onInsertToSendBox?: (text: string) => void
  onOpenCreate?: () => void
  onOpenManager?: () => void
  onOpenToolbarManager?: () => void
  onReturnFocus?: () => void
  preferencesOverride?: TerminalPreferencesDoc
  pinned?: boolean
  onPinnedChange?: (next: boolean) => void
}

export function DesktopShortcutPopover({
  disabled = false,
  className,
  open: openProp,
  onOpenChange,
  activePresetId,
  activeProcess,
  foregroundCommand,
  processOverride = null,
  onProcessOverrideChange,
  onSendSequence,
  onInsertToSendBox,
  onOpenCreate,
  onOpenManager,
  onReturnFocus,
  preferencesOverride,
  pinned: pinnedProp,
  onPinnedChange,
}: DesktopShortcutPopoverProps): ReactNode {
  const t = usePluginTranslator()
  const prefs = useTerminalPreferences(preferencesOverride)
  const [internalOpen, setInternalOpen] = useState(false)
  const popoverOpen = openProp ?? internalOpen
  const setPopoverOpen = useCallback(
    (next: boolean): void => {
      if (onOpenChange) onOpenChange(next)
      else setInternalOpen(next)
    },
    [onOpenChange],
  )

  const [persistedPinned, setPersistedPinned] = usePersistedState<boolean>(
    'desktop-shortcut-pinned',
    false,
    { tier: 'local', parse: parseDesktopShortcutPinned },
  )
  const [searchQuery, setSearchQuery] = useState('')
  const [showAllProcesses, setShowAllProcesses] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const { runningId, runnerRef } = useKeybindingRunnerState(onSendSequence, disabled)

  const pinned = pinnedProp ?? persistedPinned
  const setPinned = useCallback(
    (next: boolean): void => {
      if (onPinnedChange) onPinnedChange(next)
      else setPersistedPinned(next)
    },
    [onPinnedChange, setPersistedPinned],
  )

  useEffect(() => {
    if (!popoverOpen) {
      setSearchQuery('')
      setShowAllProcesses(false)
    }
  }, [popoverOpen])

  const desktopBindings = useMemo(
    () => prefs.keybindings.filter((kb) => kb.showInDesktop !== false),
    [prefs.keybindings],
  )
  const allAvailableProcesses = useMemo(
    () => collectConfiguredProcessScopes(desktopBindings),
    [desktopBindings],
  )
  const filteredBindings = useMemo(
    () => desktopBindings.filter((kb) => matchesShortcutQuery(kb, searchQuery)),
    [desktopBindings, searchQuery],
  )
  const partitioned = useMemo(
    () =>
      partitionKeybindingsByProcess(filteredBindings, {
        activePresetId,
        activeProcess,
        foregroundCommand,
        processOverride,
      }),
    [filteredBindings, activePresetId, activeProcess, foregroundCommand, processOverride],
  )
  const hasSearchQuery = searchQuery.trim() !== ''
  const visibleGroups = useMemo(() => {
    if (showAllProcesses) {
      return {
        matched: [] as TerminalKeybinding[],
        common: [] as TerminalKeybinding[],
        others: [] as TerminalKeybinding[],
        allFlat: filteredBindings,
      }
    }
    return {
      matched: partitioned.matched,
      common: partitioned.common,
      others: hasSearchQuery ? partitioned.others : [],
      allFlat: null as TerminalKeybinding[] | null,
    }
  }, [showAllProcesses, filteredBindings, partitioned, hasSearchQuery])

  const flatOrderedBindings = useMemo(
    () =>
      visibleGroups.allFlat !== null
        ? visibleGroups.allFlat
        : [...visibleGroups.matched, ...visibleGroups.common, ...visibleGroups.others],
    [visibleGroups],
  )

  const handleRunBinding = useCallback(
    (binding: TerminalKeybinding): void => {
      if (disabled) return
      if (binding.target === 'sendbox' && onInsertToSendBox) {
        setPopoverOpen(false)
        onInsertToSendBox(extractKeybindingSendBoxText(binding))
        return
      }
      const runner = runnerRef.current
      if (!runner) return
      if (runner.activeId() === binding.id) {
        runner.cancel()
        return
      }
      void runner.run(binding)
      setPopoverOpen(false)
      onReturnFocus?.()
    },
    [disabled, onInsertToSendBox, runnerRef, setPopoverOpen, onReturnFocus],
  )

  const listNav = useListKeyboardNav({
    count: flatOrderedBindings.length,
    initialIndex: 0,
    enabled: popoverOpen && flatOrderedBindings.length > 0,
    onSelect: (index) => {
      const picked = flatOrderedBindings[index]
      if (picked) handleRunBinding(picked)
    },
  })

  const renderBindingItem = (
    kb: TerminalKeybinding,
    flatIndex: number,
    showProcessBadges = false,
  ): ReactNode => {
    const isRunning = runningId === kb.id
    const isActive = listNav.activeIndex === flatIndex
    const summary = formatKeybindingStepsSummary(kb.steps)
    const redundant = isShortcutSummaryRedundant(kb.label, summary)
    const baseTitle = redundant ? kb.label : `${kb.label} — ${summary}`
    const processHint =
      showProcessBadges && kb.processes && kb.processes.length > 0
        ? ` [${kb.processes.slice(0, 2).join(', ')}]`
        : ''
    return (
      <button
        key={kb.id}
        ref={listNav.getItemRef(flatIndex)}
        type="button"
        disabled={disabled}
        title={`${baseTitle}${processHint}`}
        className={`term-shortcut-popover-chip${isRunning ? ' term-shortcut-popover-chip--running' : ''}${isActive ? ' term-shortcut-popover-chip--active' : ''}`}
        data-testid={`terminal-shortcut-popover-item-${kb.id}`}
        data-active={isActive ? 'true' : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => listNav.setActiveIndex(flatIndex)}
        onClick={() => handleRunBinding(kb)}
      >
        {isRunning ? (
          <HelmxIcon name="loader" size={12} className="term-shortcut-running-spin shrink-0" />
        ) : null}
        <span className="truncate">{kb.label}</span>
      </button>
    )
  }

  const autoChipLabel = partitioned.context.detectedProcess
    ? `${t(TERMINAL_INPUT_COPY.kbProcessAutoChip)} (${partitioned.context.detectedProcess})`
    : t(TERMINAL_INPUT_COPY.kbProcessAutoChip)

  return (
    <Popover
      open={popoverOpen}
      onOpenChange={(next) => {
        setPopoverOpen(next)
        if (!next) onReturnFocus?.()
      }}
    >
      <PopoverTrigger asChild>
        <IconButton
          variant={popoverOpen || pinned ? 'secondary' : 'ghost'}
          size="sm"
          icon="zap"
          active={popoverOpen || pinned}
          aria-pressed={popoverOpen || pinned}
          label={t(TERMINAL_INPUT_COPY.desktopShortcuts)}
          title={`${t(TERMINAL_INPUT_COPY.desktopShortcuts)} (${formatShortcutDisplay('Mod+Shift+M')})`}
          className={className}
          data-testid="terminal-desktop-shortcuts-trigger"
          onMouseDown={(e) => e.preventDefault()}
        />
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          side="bottom"
          align="end"
          className="term-shortcut-popover"
          data-testid="terminal-desktop-shortcut-popover"
          onOpenAutoFocus={(e) => {
            if (searchInputRef.current) {
              e.preventDefault()
              searchInputRef.current.focus()
            }
          }}
        >
          <PopoverHeader
            title={t(TERMINAL_INPUT_COPY.desktopShortcuts)}
            subtitle={`${flatOrderedBindings.length}`}
            divider
            trailing={
              <div className="flex-row-sm">
                {onOpenCreate ? (
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="plus"
                    label={t(TERMINAL_INPUT_COPY.kbNewButton)}
                    data-testid="terminal-desktop-shortcuts-create"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setPopoverOpen(false)
                      onOpenCreate()
                    }}
                  />
                ) : null}
                <IconButton
                  variant={pinned ? 'secondary' : 'ghost'}
                  size="xs"
                  icon="pin"
                  active={pinned}
                  aria-pressed={pinned}
                  label={pinned ? t(TERMINAL_INPUT_COPY.unpinPanel) : t(TERMINAL_INPUT_COPY.pinPanel)}
                  data-testid="terminal-desktop-shortcuts-pin"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const nextPinned = !pinned
                    setPinned(nextPinned)
                    if (nextPinned) setPopoverOpen(false)
                  }}
                />
                {onOpenManager ? (
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="sliders"
                    label={t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setPopoverOpen(false)
                      onOpenManager()
                    }}
                  />
                ) : null}
              </div>
            }
          />
          {desktopBindings.length === 0 ? (
            <EmptyState
              compact
              icon="zap"
              title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
              action={
                onOpenManager ? (
                  <Button variant="secondary" size="xs" onClick={onOpenManager}>
                    {t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="term-shortcut-search-bar">
                <SearchBox
                  surface="subtle"
                  size="sm"
                  inputRef={searchInputRef}
                  value={searchQuery}
                  onChange={setSearchQuery}
                  onKeyDown={(e) => {
                    if (isImeComposingEvent(e)) return
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setPopoverOpen(false)
                      onReturnFocus?.()
                      return
                    }
                    listNav.onKeyDown(e)
                  }}
                  placeholder={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)}
                  ariaLabel={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)}
                />
              </div>
              {allAvailableProcesses.length > 0 ? (
                <div
                  className="term-process-scope-bar term-process-scope-bar--popover"
                  data-testid="terminal-desktop-process-switcher"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)}>
                    <ToggleChip
                      size="xs"
                      selected={!showAllProcesses && partitioned.context.mode === 'auto'}
                      data-testid="terminal-process-chip-auto"
                      onClick={() => {
                        setShowAllProcesses(false)
                        onProcessOverrideChange?.(null)
                      }}
                    >
                      {autoChipLabel}
                    </ToggleChip>
                    {allAvailableProcesses.map((proc) => (
                      <ToggleChip
                        key={proc}
                        size="xs"
                        mono
                        selected={
                          !showAllProcesses &&
                          partitioned.context.mode === 'manual' &&
                          partitioned.context.effectiveProcess === proc
                        }
                        data-testid={`terminal-process-chip-${proc}`}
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
                      data-testid="terminal-process-chip-all"
                      onClick={() => setShowAllProcesses(true)}
                    >
                      {t(TERMINAL_INPUT_COPY.kbProcessAllChip)}
                    </ToggleChip>
                  </ToggleChipGroup>
                </div>
              ) : null}
              {flatOrderedBindings.length === 0 ? (
                <EmptyState compact icon="search" title={t(TERMINAL_INPUT_COPY.shortcutDeckNoMatch)} />
              ) : visibleGroups.allFlat !== null ? (
                <div className="term-shortcut-popover-list">
                  <div className="term-shortcut-popover-grid" data-testid="terminal-shortcut-popover-grid">
                    {visibleGroups.allFlat.map((kb, idx) => renderBindingItem(kb, idx, true))}
                  </div>
                </div>
              ) : (
                <div className="term-shortcut-popover-list">
                  {visibleGroups.matched.length > 0 ? (
                    <div className="term-shortcut-popover-section">
                      <div className="term-shortcut-section-label">
                        {partitioned.context.effectiveProcess ?? t(TERMINAL_INPUT_COPY.kbRecommendedSection)}
                      </div>
                      <div className="term-shortcut-popover-grid">
                        {visibleGroups.matched.map((kb, idx) => renderBindingItem(kb, idx))}
                      </div>
                    </div>
                  ) : null}
                  {visibleGroups.common.length > 0 ? (
                    <div className="term-shortcut-popover-section">
                      {visibleGroups.matched.length > 0 || visibleGroups.others.length > 0 ? (
                        <div className="term-shortcut-section-label">
                          {t(TERMINAL_INPUT_COPY.kbCommonSection)}
                        </div>
                      ) : null}
                      <div className="term-shortcut-popover-grid">
                        {visibleGroups.common.map((kb, idx) =>
                          renderBindingItem(kb, visibleGroups.matched.length + idx),
                        )}
                      </div>
                    </div>
                  ) : null}
                  {visibleGroups.others.length > 0 ? (
                    <div className="term-shortcut-popover-section">
                      <div className="term-shortcut-section-label">
                        {t(TERMINAL_INPUT_COPY.kbOtherPresetsSection)}
                      </div>
                      <div className="term-shortcut-popover-grid">
                        {visibleGroups.others.map((kb, idx) =>
                          renderBindingItem(
                            kb,
                            visibleGroups.matched.length + visibleGroups.common.length + idx,
                            true,
                          ),
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </>
          )}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}

export interface DesktopMacroStripProps {
  disabled?: boolean
  activePresetId?: string
  activeProcess?: string
  foregroundCommand?: string
  processOverride?: string | null
  preferencesOverride?: TerminalPreferencesDoc
  onSendSequence: (sequence: string) => void
  onInsertToSendBox?: (text: string) => void
  onOpenProcessSwitcher?: () => void
  onOpenManager?: () => void
  onUnpin?: () => void
}

export function DesktopMacroStrip({
  disabled = false,
  activePresetId,
  activeProcess,
  foregroundCommand,
  processOverride = null,
  preferencesOverride,
  onSendSequence,
  onInsertToSendBox,
  onOpenProcessSwitcher,
  onOpenManager,
  onUnpin,
}: DesktopMacroStripProps): ReactNode {
  const t = usePluginTranslator()
  const prefs = useTerminalPreferences(preferencesOverride)
  const { runningId, runnerRef } = useKeybindingRunnerState(onSendSequence, disabled)

  const partitioned = useMemo(() => {
    const desktopOnly = prefs.keybindings.filter((kb) => kb.showInDesktop !== false)
    return partitionKeybindingsByProcess(desktopOnly, {
      activePresetId,
      activeProcess,
      foregroundCommand,
      processOverride,
    })
  }, [prefs.keybindings, activePresetId, activeProcess, foregroundCommand, processOverride])

  const handleRun = useCallback(
    (kb: TerminalKeybinding): void => {
      if (disabled) return
      if (kb.target === 'sendbox' && onInsertToSendBox) {
        onInsertToSendBox(extractKeybindingSendBoxText(kb))
        return
      }
      const runner = runnerRef.current
      if (!runner) return
      if (runner.activeId() === kb.id) runner.cancel()
      else void runner.run(kb)
    },
    [disabled, onInsertToSendBox, runnerRef],
  )

  const renderMacroChip = (kb: TerminalKeybinding): ReactNode => {
    const isRunning = runningId === kb.id
    const summary = formatKeybindingStepsSummary(kb.steps)
    const redundant = isShortcutSummaryRedundant(kb.label, summary)
    return (
      <button
        key={kb.id}
        type="button"
        disabled={disabled}
        title={redundant ? kb.label : `${kb.label} — ${summary}`}
        className={`term-desktop-macro-chip${isRunning ? ' term-desktop-macro-chip--running' : ''}`}
        data-testid={`terminal-macro-strip-item-${kb.id}`}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => handleRun(kb)}
      >
        <HelmxIcon
          name={isRunning ? 'loader' : resolveShortcutIcon(kb.icon)}
          size={12}
          className={isRunning ? 'term-shortcut-running-spin' : undefined}
        />
        <span>{kb.label}</span>
      </button>
    )
  }

  const showScopeChip = partitioned.availableProcesses.length > 0
  const isManualScope = partitioned.context.mode === 'manual'
  const scopeLabel = partitioned.context.effectiveProcess ?? t(TERMINAL_INPUT_COPY.kbProcessAutoChip)

  return (
    <div
      className="term-desktop-macro-strip"
      role="toolbar"
      tabIndex={-1}
      aria-label={t(TERMINAL_INPUT_COPY.desktopShortcuts)}
      data-testid="terminal-desktop-macro-strip"
      onMouseDown={(e) => e.preventDefault()}
    >
      {showScopeChip ? (
        <button
          type="button"
          className={`term-desktop-macro-scope-chip mono${isManualScope ? ' term-desktop-macro-scope-chip--manual' : ''}`}
          title={
            isManualScope
              ? t(TERMINAL_INPUT_COPY.kbProcessManualHint)
              : t(TERMINAL_INPUT_COPY.kbProcessAutoHint)
          }
          data-testid="terminal-macro-strip-scope-chip"
          data-scope-mode={partitioned.context.mode}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onOpenProcessSwitcher?.()}
        >
          <span>{scopeLabel}</span>
        </button>
      ) : null}
      <div className="term-desktop-macro-strip-chips">
        {partitioned.recommended.length === 0 ? (
          <span className="term-desktop-macro-strip-empty">
            {t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
          </span>
        ) : (
          <>
            {partitioned.matched.map(renderMacroChip)}
            {partitioned.matched.length > 0 && partitioned.common.length > 0 ? (
              <span className="term-desktop-macro-divider" aria-hidden="true" />
            ) : null}
            {partitioned.common.map(renderMacroChip)}
          </>
        )}
      </div>
      <div className="flex-row-sm shrink-0">
        {onOpenManager ? (
          <IconButton
            variant="ghost"
            size="xs"
            icon="sliders"
            label={t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onOpenManager}
          />
        ) : null}
        {onUnpin ? (
          <IconButton
            variant="ghost"
            size="xs"
            icon="x"
            label={t(TERMINAL_INPUT_COPY.unpinPanel)}
            data-testid="terminal-desktop-macro-strip-unpin"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onUnpin}
          />
        ) : null}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// TerminalShortcutsDrawer
// ---------------------------------------------------------------------------

export interface TerminalShortcutCreateSeed {
  readonly text: string
  readonly process?: string
}

export interface TerminalShortcutsDrawerProps {
  open: boolean
  inline?: boolean
  onClose: () => void
  initialTab?: TerminalShortcutsDrawerTab
  initialMode?: 'list' | 'create'
  initialCreateSeed?: TerminalShortcutCreateSeed | null
  preferencesOverride?: TerminalPreferencesDoc
  presets?: readonly TerminalPreset[]
}

export function TerminalShortcutsDrawer({
  open,
  inline,
  onClose,
  initialTab = 'macros',
  initialMode = 'list',
  initialCreateSeed = null,
  preferencesOverride,
  presets,
}: TerminalShortcutsDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const { active: screenActive } = useScreenTabHost()
  const drawerBodyRef = useRef<HTMLDivElement | null>(null)
  const prefs = useTerminalPreferences(preferencesOverride)

  const [activeTab, setActiveTab] = useState<TerminalShortcutsDrawerTab>(initialTab)
  const [listSearch, setListSearch] = useState('')
  const [processFilter, setProcessFilter] = useState<string>('all')
  const [editing, setEditing] = useState<'create' | TerminalKeybinding | null>(null)
  const [editorMode, setEditorMode] = useState<MacroEditorMode>('command')
  const [commandDraft, setCommandDraft] = useState<MacroCommandDraft>({ text: '', dispatch: 'execute' })
  const [chordDraft, setChordDraft] = useState<MacroChordDraft>({
    ctrl: false,
    alt: false,
    shift: false,
    key: '',
  })
  const [steps, setSteps] = useState<TerminalKeybindingStep[]>([])
  const [selectedStepIdx, setSelectedStepIdx] = useState<number | null>(null)
  const [label, setLabel] = useState('')
  const [labelTouched, setLabelTouched] = useState(false)
  const [icon, setIcon] = useState<HelmxIconName>('zap')
  const [showInDesktop, setShowInDesktop] = useState(true)
  const [pinToMobileBar, setPinToMobileBar] = useState(false)
  const [processes, setProcesses] = useState<string[]>([])
  const [recording, setRecording] = useState(false)
  const [optimisticBindings, setOptimisticBindings] = useState<TerminalKeybinding[] | null>(null)
  const [draftIds, setDraftIds] = useState<string[]>([])
  const [selectedKeybarId, setSelectedKeybarId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<TerminalKeybinding | null>(null)
  const [confirmResetMacrosOpen, setConfirmResetMacrosOpen] = useState(false)
  const [confirmResetKeybarOpen, setConfirmResetKeybarOpen] = useState(false)

  const displayedBindings = optimisticBindings ?? prefs.keybindings
  const mobileBarSet = useMemo(() => new Set(prefs.mobileToolbarIds), [prefs.mobileToolbarIds])
  const isCoarsePointer = useMemo(() => isCoarsePointerDevice(), [])

  useEffect(() => {
    setOptimisticBindings(null)
  }, [prefs.keybindings])

  const openCreateEditor = useCallback(
    (opts?: { pinMobile?: boolean; seed?: TerminalShortcutCreateSeed | null; defaultProcess?: string }): void => {
      const seed = opts?.seed ?? null
      const initialProc = normalizeProcessScope(seed?.process ?? opts?.defaultProcess)
      setActiveTab('macros')
      setEditing('create')
      setEditorMode('command')
      setCommandDraft(
        seed !== null
          ? { text: seed.text, dispatch: 'sendbox' }
          : { text: '', dispatch: 'execute' },
      )
      setChordDraft({ ctrl: false, alt: false, shift: false, key: '' })
      setSteps([])
      setSelectedStepIdx(null)
      setLabel('')
      setLabelTouched(false)
      setIcon('zap')
      setShowInDesktop(true)
      setPinToMobileBar(Boolean(opts?.pinMobile))
      setProcesses(initialProc !== '' ? [initialProc] : [])
      setRecording(false)
      setErrorMessage(null)
    },
    [],
  )

  const openEditEditor = useCallback(
    (binding: TerminalKeybinding): void => {
      const inferred = inferMacroEditorDraft(binding)
      setActiveTab('macros')
      setEditing(binding)
      setEditorMode(inferred.mode)
      setCommandDraft(inferred.command)
      setChordDraft(inferred.chord)
      setSteps(inferred.steps)
      setSelectedStepIdx(null)
      setLabel(binding.label)
      setLabelTouched(true)
      setIcon(resolveShortcutIcon(binding.icon))
      setShowInDesktop(binding.showInDesktop !== false)
      setPinToMobileBar(mobileBarSet.has(`kb:${binding.id}`))
      setProcesses(binding.processes ? [...binding.processes] : [])
      setRecording(false)
      setErrorMessage(null)
    },
    [mobileBarSet],
  )

  const prevOpenRef = useRef(false)
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!open) {
      setRecording(false)
      setConfirmResetMacrosOpen(false)
      setConfirmResetKeybarOpen(false)
      return
    }
    if (justOpened) {
      setActiveTab(initialTab)
      setListSearch('')
      setProcessFilter('all')
      setErrorMessage(null)
      setDeleteTarget(null)
      setConfirmResetMacrosOpen(false)
      setConfirmResetKeybarOpen(false)
      setRecording(false)
      setDraftIds([...prefs.mobileToolbarIds])
      setSelectedKeybarId(null)
      if (initialTab === 'macros' && (initialMode === 'create' || initialCreateSeed !== null)) {
        openCreateEditor({ seed: initialCreateSeed })
      } else {
        setEditing(null)
      }
    }
  }, [open, initialTab, initialMode, initialCreateSeed, prefs.mobileToolbarIds, openCreateEditor])

  useEffect(() => {
    if (!open) return
    setDraftIds((prev) =>
      prev.length === 0 && prefs.mobileToolbarIds.length > 0 && activeTab !== 'keybar'
        ? [...prefs.mobileToolbarIds]
        : prev,
    )
  }, [open, activeTab, prefs.mobileToolbarIds])

  const appendSteps = useCallback((nextItems: readonly TerminalKeybindingStep[]): void => {
    if (nextItems.length === 0) return
    setSteps((prev) =>
      prev.length >= MAX_KEYBINDING_STEPS
        ? prev
        : [...prev, ...nextItems.slice(0, MAX_KEYBINDING_STEPS - prev.length)],
    )
  }, [])

  useEffect(() => {
    if (!screenActive) setRecording(false)
  }, [screenActive])

  useEffect(() => {
    if (!open || !screenActive || !editing || !recording || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposingEvent(event)) return
      if (drawerBodyRef.current !== null && !isTerminalElementVisible(drawerBodyRef.current)) return
      if (isEditableTarget(document.activeElement)) return
      const step = keyboardEventToKeyStep(event)
      if (!step) return
      event.preventDefault()
      event.stopPropagation()
      if (editorMode === 'chord') {
        const inferred = inferMacroEditorDraft({ steps: [step] })
        if (inferred.mode === 'chord') setChordDraft(inferred.chord)
        else if (step.kind === 'text' && step.value.length === 1) {
          setChordDraft({
            ctrl: Boolean(event.ctrlKey),
            alt: Boolean(event.altKey),
            shift: Boolean(event.shiftKey),
            key: step.value,
          })
        }
        setRecording(false)
      } else {
        appendSteps([step])
      }
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): capture-phase macro chord recorder while recording is active (gated by screenActive/visibility/IME)
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, screenActive, editing, recording, editorMode, appendSteps])

  const compiledMacro = useMemo((): {
    steps: TerminalKeybindingStep[]
    target: TerminalKeybindingTarget
  } => {
    if (editorMode === 'command') return buildMacroStepsFromCommand(commandDraft)
    if (editorMode === 'chord') return { steps: buildMacroStepsFromChord(chordDraft), target: 'terminal' }
    return { steps: steps.map((s) => ({ ...s })), target: 'terminal' }
  }, [editorMode, commandDraft, chordDraft, steps])

  const autoSuggestedLabel = useMemo(
    () => suggestMacroLabel(editorMode, commandDraft, chordDraft, compiledMacro.steps),
    [editorMode, commandDraft, chordDraft, compiledMacro.steps],
  )
  const effectiveLabel = labelTouched ? label : label || autoSuggestedLabel

  const handleModeChange = (nextMode: MacroEditorMode): void => {
    if (nextMode === editorMode) return
    setRecording(false)
    if (nextMode === 'sequence') {
      if (compiledMacro.steps.length > 0) setSteps(compiledMacro.steps)
      setSelectedStepIdx(null)
    } else if (nextMode === 'command' && editorMode === 'sequence' && steps.length > 0) {
      const inferred = inferMacroEditorDraft({ steps })
      if (inferred.mode === 'command') setCommandDraft(inferred.command)
      else {
        const textOnly = extractKeybindingSendBoxText({ id: 'tmp', label: 'tmp', steps })
        if (textOnly !== '') setCommandDraft((prev) => ({ ...prev, text: textOnly }))
      }
    } else if (nextMode === 'chord' && editorMode === 'sequence' && steps.length > 0) {
      const inferred = inferMacroEditorDraft({ steps })
      if (inferred.mode === 'chord') setChordDraft(inferred.chord)
    }
    setEditorMode(nextMode)
  }

  const persistPreferences = async (payload: {
    keybindings?: TerminalKeybinding[]
    mobileToolbarIds?: string[]
  }): Promise<boolean> => {
    setSaving(true)
    setErrorMessage(null)
    try {
      await ctx.callAction('preferences_save', payload)
      return true
    } catch (err) {
      setErrorMessage(formatErrorMessage(err))
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleSaveEditor = async (): Promise<void> => {
    const trimmedLabel = effectiveLabel.trim()
    if (trimmedLabel === '' || compiledMacro.steps.length === 0 || saving) return
    const nextId = editing === 'create' || editing === null ? `custom-${Date.now()}` : editing.id
    const nextItem: TerminalKeybinding = {
      id: nextId,
      label: trimmedLabel.slice(0, 48),
      icon,
      steps: compiledMacro.steps.map((s) => ({ ...s })),
      showInDesktop,
      ...(processes.length > 0 ? { processes } : {}),
      ...(compiledMacro.target === 'sendbox' ? { target: 'sendbox' } : {}),
      ...(editing !== 'create' && editing?.builtin ? { builtin: true } : {}),
    }
    const exists = prefs.keybindings.some((item) => item.id === nextItem.id)
    const nextKeybindings = exists
      ? prefs.keybindings.map((item) => (item.id === nextItem.id ? nextItem : item))
      : [...prefs.keybindings, nextItem]

    const toolbarToken = `kb:${nextItem.id}`
    const currentlyPinned = prefs.mobileToolbarIds.includes(toolbarToken)
    const nextToolbarIds =
      pinToMobileBar && !currentlyPinned
        ? [...prefs.mobileToolbarIds, toolbarToken]
        : !pinToMobileBar && currentlyPinned
          ? prefs.mobileToolbarIds.filter((id) => id !== toolbarToken)
          : undefined

    const ok = await persistPreferences({
      keybindings: nextKeybindings,
      ...(nextToolbarIds !== undefined ? { mobileToolbarIds: nextToolbarIds } : {}),
    })
    if (ok) {
      if (nextToolbarIds !== undefined) setDraftIds(nextToolbarIds)
      setRecording(false)
      setEditing(null)
    }
  }

  const handleReorderMacros = async (from: number, to: number): Promise<void> => {
    if (from === to || saving) return
    const nextList = moveArrayItem(displayedBindings, from, to)
    setOptimisticBindings(nextList)
    if (!(await persistPreferences({ keybindings: nextList }))) setOptimisticBindings(null)
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget || saving) return
    const targetId = deleteTarget.id
    const nextList = prefs.keybindings.filter((item) => item.id !== targetId)
    const toolbarToken = `kb:${targetId}`
    const nextToolbarIds = prefs.mobileToolbarIds.includes(toolbarToken)
      ? prefs.mobileToolbarIds.filter((id) => id !== toolbarToken)
      : undefined
    const ok = await persistPreferences({
      keybindings: nextList,
      ...(nextToolbarIds !== undefined ? { mobileToolbarIds: nextToolbarIds } : {}),
    })
    if (ok) {
      if (nextToolbarIds !== undefined) setDraftIds(nextToolbarIds)
      setDeleteTarget(null)
      if (editing !== 'create' && editing?.id === targetId) setEditing(null)
    }
  }

  const handleConfirmResetMacros = async (): Promise<void> => {
    if (saving) return
    const defaults = DEFAULT_AGENT_KEYBINDINGS.map((kb) => ({
      ...kb,
      steps: kb.steps.map((s) => ({ ...s })),
    }))
    if (await persistPreferences({ keybindings: defaults })) setConfirmResetMacrosOpen(false)
  }

  const handleSaveKeybar = async (): Promise<void> => {
    if (!saving && (await persistPreferences({ mobileToolbarIds: draftIds }))) onClose()
  }

  const handleConfirmResetKeybar = async (): Promise<void> => {
    if (saving) return
    const defaults = [...DEFAULT_MOBILE_TOOLBAR_IDS]
    setDraftIds(defaults)
    setSelectedKeybarId(null)
    setConfirmResetKeybarOpen(false)
    await persistPreferences({ mobileToolbarIds: defaults })
  }

  const applyTemplate = (tpl: KeybindingQuickTemplate): void => {
    const inferred = inferMacroEditorDraft({ steps: tpl.steps.map((s) => ({ ...s })) })
    setEditorMode(inferred.mode)
    setCommandDraft(inferred.command)
    setChordDraft(inferred.chord)
    setSteps(inferred.steps)
    setLabel(tpl.label)
    setLabelTouched(true)
    setIcon(tpl.icon)
    setSelectedStepIdx(null)
  }

  const keybarDirty = useMemo(
    () => !sameStringArray(draftIds, prefs.mobileToolbarIds),
    [draftIds, prefs.mobileToolbarIds],
  )
  const availableProcesses = useMemo(
    () => collectConfiguredProcessScopes(displayedBindings),
    [displayedBindings],
  )
  const effectiveProcessFilter =
    processFilter === 'all' || processFilter === 'common' || availableProcesses.includes(processFilter)
      ? processFilter
      : 'all'
  const filteredList = useMemo(
    () =>
      displayedBindings
        .map((kb, originalIndex) => ({ kb, originalIndex }))
        .filter(({ kb }) => {
          if (effectiveProcessFilter === 'common') {
            if (kb.processes && kb.processes.length > 0) return false
          } else if (effectiveProcessFilter !== 'all') {
            if (!kb.processes || !kb.processes.includes(effectiveProcessFilter)) return false
          }
          return matchesShortcutQuery(kb, listSearch)
        }),
    [displayedBindings, listSearch, effectiveProcessFilter],
  )
  const activeCreateProcess =
    effectiveProcessFilter !== 'all' && effectiveProcessFilter !== 'common'
      ? effectiveProcessFilter
      : undefined

  const isEditing = activeTab === 'macros' && editing !== null
  const isEditingExisting = isEditing && editing !== 'create'
  const canSaveMacro = !saving && effectiveLabel.trim() !== '' && compiledMacro.steps.length > 0

  const handleEditorKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposingEvent(e)) return
    if (isEditing && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSaveMacro) {
      e.preventDefault()
      void handleSaveEditor()
    }
  }

  const drawerTitle = isEditing
    ? isEditingExisting
      ? editing.label
      : t(TERMINAL_INPUT_COPY.kbNewTitle)
    : t(TERMINAL_INPUT_COPY.unifiedManagerTitle)

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      title={drawerTitle}
      initialFocus={isEditing ? 'first-field' : 'container'}
      onEscapeKeyDown={(event) => {
        if (isEditing) {
          event.preventDefault()
          setRecording(false)
          setEditing(null)
        }
      }}
      footer={
        isEditing ? (
          <div className="flex-row-sm w-full">
            {isEditingExisting ? (
              <Button
                variant="danger"
                size="sm"
                icon="trash-2"
                disabled={saving}
                onClick={() => setDeleteTarget(editing)}
              >
                {t(TERMINAL_INPUT_COPY.kbDelete)}
              </Button>
            ) : null}
            <div className="flex-1" />
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => {
                setRecording(false)
                setEditing(null)
              }}
            >
              {t(TERMINAL_INPUT_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              pending={saving}
              disabled={!canSaveMacro}
              data-testid="terminal-kb-save-btn"
              onClick={() => void handleSaveEditor()}
            >
              {t(TERMINAL_INPUT_COPY.save)}
            </Button>
          </div>
        ) : activeTab === 'macros' ? (
          <div className="flex-row-sm w-full">
            <Button
              variant="secondary"
              size="sm"
              icon="rotate-ccw"
              disabled={saving}
              data-testid="terminal-kb-reset-defaults"
              onClick={() => setConfirmResetMacrosOpen(true)}
            >
              {t(TERMINAL_INPUT_COPY.kbResetDefaults)}
            </Button>
            <div className="flex-1" />
            <Button
              variant="primary"
              size="sm"
              icon="plus"
              disabled={saving}
              data-testid="terminal-kb-new-btn"
              onClick={() => openCreateEditor({ defaultProcess: activeCreateProcess })}
            >
              {t(TERMINAL_INPUT_COPY.kbNewButton)}
            </Button>
          </div>
        ) : (
          <div className="flex-row-sm w-full">
            <Button
              variant="secondary"
              size="sm"
              icon="rotate-ccw"
              disabled={saving}
              data-testid="terminal-toolbar-reset-defaults"
              onClick={() => setConfirmResetKeybarOpen(true)}
            >
              {t(TERMINAL_INPUT_COPY.kbResetDefaults)}
            </Button>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
              {t(TERMINAL_INPUT_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              pending={saving}
              disabled={!keybarDirty}
              data-testid="terminal-toolbar-save-btn"
              onClick={() => void handleSaveKeybar()}
            >
              {t(TERMINAL_INPUT_COPY.save)}
            </Button>
          </div>
        )
      }
      aux={
        <>
          <ConfirmDialog
            open={deleteTarget !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setDeleteTarget(null)
            }}
            inline={inline}
            danger
            pending={saving}
            title={t(TERMINAL_INPUT_COPY.kbDeleteConfirmTitle)}
            description={t(TERMINAL_INPUT_COPY.kbDeleteConfirmDesc)}
            confirmText={t(TERMINAL_INPUT_COPY.kbDelete)}
            onConfirm={() => void handleConfirmDelete()}
          />
          <ConfirmDialog
            open={confirmResetMacrosOpen}
            onOpenChange={setConfirmResetMacrosOpen}
            inline={inline}
            danger
            pending={saving}
            title={t(TERMINAL_INPUT_COPY.kbResetConfirmTitle)}
            description={t(TERMINAL_INPUT_COPY.kbResetConfirmDesc)}
            confirmText={t(TERMINAL_INPUT_COPY.kbResetDefaults)}
            cancelText={t(TERMINAL_INPUT_COPY.cancel)}
            onConfirm={() => void handleConfirmResetMacros()}
          />
          <ConfirmDialog
            open={confirmResetKeybarOpen}
            onOpenChange={setConfirmResetKeybarOpen}
            inline={inline}
            danger
            pending={saving}
            title={t(TERMINAL_INPUT_COPY.toolbarResetConfirmTitle)}
            description={t(TERMINAL_INPUT_COPY.toolbarResetConfirmDesc)}
            confirmText={t(TERMINAL_INPUT_COPY.kbResetDefaults)}
            cancelText={t(TERMINAL_INPUT_COPY.cancel)}
            onConfirm={() => void handleConfirmResetKeybar()}
          />
        </>
      }
    >
      <div
        ref={drawerBodyRef}
        data-testid={
          activeTab === 'keybar'
            ? 'terminal-toolbar-manager-drawer'
            : 'terminal-keybinding-manager-drawer'
        }
        onKeyDown={handleEditorKeyDown}
      >
        <Stack gap="md">
          {!isEditing ? (
            <Tabs
              variant="underline"
              value={activeTab}
              onValueChange={(next) => {
                if (next === 'macros' || next === 'keybar') {
                  setActiveTab(next)
                  setErrorMessage(null)
                }
              }}
            >
              <TabsList scrollable>
                <TabsTrigger value="macros" data-testid="terminal-shortcuts-tab-macros">
                  {t(TERMINAL_INPUT_COPY.unifiedTabMacros)}
                  <TabCount>{displayedBindings.length}</TabCount>
                </TabsTrigger>
                <TabsTrigger value="keybar" data-testid="terminal-shortcuts-tab-keybar">
                  {t(TERMINAL_INPUT_COPY.unifiedTabKeybar)}
                  <TabCount>{draftIds.length}</TabCount>
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}

          {errorMessage ? <Callout tone="err">{errorMessage}</Callout> : null}

          {activeTab === 'macros' && !isEditing ? (
            <MacroListView
              bindings={displayedBindings}
              filteredList={filteredList}
              listSearch={listSearch}
              onListSearchChange={setListSearch}
              availableProcesses={availableProcesses}
              processFilter={effectiveProcessFilter}
              onProcessFilterChange={setProcessFilter}
              mobileBarSet={mobileBarSet}
              saving={saving}
              onCreate={() => openCreateEditor({ defaultProcess: activeCreateProcess })}
              onEdit={openEditEditor}
              onDelete={setDeleteTarget}
              onReorder={(from, to) => void handleReorderMacros(from, to)}
            />
          ) : activeTab === 'macros' && isEditing ? (
            <MacroEditorForm
              isEditingExisting={isEditingExisting}
              isCoarsePointer={isCoarsePointer}
              editorMode={editorMode}
              commandDraft={commandDraft}
              chordDraft={chordDraft}
              steps={steps}
              selectedStepIdx={selectedStepIdx}
              label={label}
              effectiveLabel={effectiveLabel}
              labelTouched={labelTouched}
              icon={icon}
              showInDesktop={showInDesktop}
              pinToMobileBar={pinToMobileBar}
              processes={processes}
              knownProcesses={availableProcesses}
              presets={presets}
              recording={recording}
              onBack={() => {
                setRecording(false)
                setEditing(null)
              }}
              onApplyTemplate={applyTemplate}
              onModeChange={handleModeChange}
              onCommandDraftChange={setCommandDraft}
              onChordDraftChange={setChordDraft}
              onToggleRecording={() => {
                setRecording((prev) => {
                  const next = !prev
                  if (next && document.activeElement instanceof HTMLElement) {
                    document.activeElement.blur()
                  }
                  return next
                })
              }}
              onClearSteps={() => {
                setSteps([])
                setSelectedStepIdx(null)
              }}
              onSelectStep={setSelectedStepIdx}
              onMoveSelectedStep={(delta) => {
                if (selectedStepIdx === null) return
                const nextIdx = selectedStepIdx + delta
                if (nextIdx < 0 || nextIdx >= steps.length) return
                setSteps((prev) => moveArrayItem(prev, selectedStepIdx, nextIdx))
                setSelectedStepIdx(nextIdx)
              }}
              onDeleteSelectedStep={() => {
                if (selectedStepIdx === null) return
                setSteps((prev) => prev.filter((_, idx) => idx !== selectedStepIdx))
                setSelectedStepIdx(null)
              }}
              onUpdateSelectedStepValue={(nextValue) => {
                if (selectedStepIdx === null) return
                setSteps((prev) =>
                  prev.map((step, idx) => {
                    if (idx !== selectedStepIdx) return step
                    if (step.kind === 'delay') {
                      const ms = clampDelayMs(nextValue)
                      return { kind: 'delay', value: String(ms), delayMs: ms }
                    }
                    return { ...step, value: nextValue }
                  }),
                )
              }}
              onAppendSteps={appendSteps}
              onLabelChange={(next) => {
                setLabelTouched(true)
                setLabel(next)
              }}
              onIconChange={setIcon}
              onPinToMobileBarChange={setPinToMobileBar}
              onShowInDesktopChange={setShowInDesktop}
              onToggleProcess={(proc) =>
                setProcesses((prev) =>
                  prev.includes(proc) ? prev.filter((item) => item !== proc) : [...prev, proc].slice(0, 16),
                )
              }
              onAddProcesses={(nextProcs) =>
                setProcesses((prev) => {
                  const next = [...prev]
                  for (const proc of nextProcs) {
                    if (!next.includes(proc) && next.length < 16) next.push(proc)
                  }
                  return next
                })
              }
            />
          ) : (
            <MobileKeybarEditor
              draftIds={draftIds}
              keybindings={prefs.keybindings}
              selectedKeybarId={selectedKeybarId}
              onSelectKeybarId={setSelectedKeybarId}
              onToggleItem={(id) =>
                setDraftIds((prev) => {
                  if (prev.includes(id)) {
                    if (selectedKeybarId === id) setSelectedKeybarId(null)
                    return prev.filter((item) => item !== id)
                  }
                  return [...prev, id]
                })
              }
              onMoveItem={(from, to) => setDraftIds((prev) => moveArrayItem(prev, from, to))}
              onCreatePinnedMacro={() => openCreateEditor({ pinMobile: true })}
            />
          )}
        </Stack>
      </div>
    </DetailDrawer>
  )
}
