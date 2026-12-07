/**
 * Unified Shortcuts & Mobile Keybar Manager (`TerminalShortcutsDrawer`),
 * Desktop Shortcut Popover (`DesktopShortcutPopover`), and pinned `DesktopMacroStrip`:
 * - Single Quiet Surface `<DetailDrawer>` with canonical `<Tabs variant="underline">` switching
 *   between `Macros` and `Mobile Keybar` (zero split-brain between two drawers; deep-links
 *   `?drawer=shortcuts` and `?drawer=toolbar` land directly on their respective tab);
 * - Layered Escape (`DetailDrawer.onEscapeKeyDown`): 1st Escape returns from macro editor to
 *   the macro list; 2nd Escape closes the drawer;
 * - Intent-First 3-mode macro editor (`Command / Text` | `Key Chord` | `Multi-Step`) with
 *   lossless mode promotion, auto-suggested labels, touch-friendly chord builder (zero desktop-only
 *   dead states on mobile), inline step editing, and atomic `Pin to mobile keybar` + `Desktop`
 *   visibility switches;
 * - WYSIWYG wrapping keycap preview tray for Mobile Keybar with 2D pointer-capture drag reorder,
 *   large tap-to-select `[<- Move Earlier] [Move Later ->] [Remove]` bar, localized human labels
 *   (zero raw code IDs like `arrow-up` / `sendbox`), and `<ConfirmDialog danger>` reset guard.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  Badge,
  Button,
  Callout,
  Card,
  ConfirmDialog,
  DetailDrawer,
  EmptyState,
  Field,
  HelmxIcon,
  IconButton,
  Input,
  Kbd,
  List,
  ListRow,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverPortal,
  PopoverTrigger,
  SearchBox,
  SegmentedControl,
  Stack,
  Switch,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  formatShortcutDisplay,
  useListKeyboardNav,
  usePersistedState,
  type HelmxIconName,
} from '@helmx/ui'
import { usePluginContext, usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import { formatErrorMessage, type TerminalPreset } from './types.ts'
import {
  BUILTIN_MOBILE_TOOLBAR_ITEMS,
  CHORD_BASE_KEY_OPTIONS,
  DEFAULT_AGENT_KEYBINDINGS,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  KEYBINDING_QUICK_TEMPLATES,
  MAX_KEYBINDING_STEPS,
  SHORTCUT_ICON_OPTIONS,
  TERMINAL_INPUT_COPY,
  TERMINAL_PREFERENCES_DOC,
  buildMacroStepsFromChord,
  buildMacroStepsFromCommand,
  clampDelayMs,
  createKeybindingRunner,
  extractKeybindingSendBoxText,
  formatKeybindingStep,
  formatKeybindingStepsSummary,
  formatMacroChordLabel,
  getStepDelayMs,
  getToolbarItemLocalizedLabel,
  inferMacroEditorDraft,
  isCompactShortcutKbd,
  isShortcutSummaryRedundant,
  keyboardEventToKeyStep,
  parseDesktopShortcutPinned,
  parsePreferencesDoc,
  partitionKeybindingsByPreset,
  resolveMobileToolbarItem,
  suggestMacroLabel,
  type KeybindingQuickTemplate,
  type KeybindingRunner,
  type MacroChordDraft,
  type MacroCommandDispatchMode,
  type MacroCommandDraft,
  type MacroEditorMode,
  type TerminalKeybinding,
  type TerminalKeybindingStep,
  type TerminalKeybindingTarget,
  type TerminalPreferencesDoc,
} from './keybindings.ts'

// ---------------------------------------------------------------------------
// Internal static key picker catalogs
// ---------------------------------------------------------------------------

const NAV_PICKER_KEYS: readonly { key: string; label: string }[] = [
  { key: 'Enter', label: 'Enter' },
  { key: 'Escape', label: 'Esc' },
  { key: 'Tab', label: 'Tab' },
  { key: 'BTab', label: 'Shift+Tab' },
  { key: 'BSpace', label: 'BS' },
  { key: 'Up', label: '↑' },
  { key: 'Down', label: '↓' },
  { key: 'Left', label: '←' },
  { key: 'Right', label: '→' },
  { key: 'Home', label: 'Home' },
  { key: 'End', label: 'End' },
  { key: 'PageUp', label: 'PgUp' },
  { key: 'PageDown', label: 'PgDn' },
]

const FN_PICKER_KEYS: readonly string[] = [
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
]

const ALPHA_LETTERS: readonly string[] = 'abcdefghijklmnopqrstuvwxyz'.split('')
const DELAY_PRESETS_MS: readonly number[] = [40, 100, 200, 500]

type PickerTabId = 'nav' | 'fn' | 'mod' | 'text'
export type TerminalShortcutsDrawerTab = 'macros' | 'keybar'

function isEditableTarget(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true
  return el instanceof HTMLElement && el.isContentEditable
}

function moveArrayItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) {
    return [...list]
  }
  const next = [...list]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  return next
}

function matchesShortcutQuery(kb: TerminalKeybinding, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') return true
  if (kb.label.toLowerCase().includes(q)) return true
  if (kb.id.toLowerCase().includes(q)) return true
  return formatKeybindingStepsSummary(kb.steps).toLowerCase().includes(q)
}

function resolveShortcutIcon(icon: string | undefined): HelmxIconName {
  if (icon && (SHORTCUT_ICON_OPTIONS as readonly string[]).includes(icon)) {
    return icon as HelmxIconName
  }
  return 'zap'
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// DesktopShortcutPopover (keyboard-navigable macro palette) & DesktopMacroStrip
// ---------------------------------------------------------------------------

export interface DesktopShortcutPopoverProps {
  disabled?: boolean
  className?: string
  open?: boolean
  onOpenChange?: (next: boolean) => void
  activePresetId?: string
  onSendSequence: (sequence: string) => void
  onInsertToSendBox?: (text: string) => void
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
  onSendSequence,
  onInsertToSendBox,
  onOpenManager,
  onReturnFocus,
  preferencesOverride,
  pinned: pinnedProp,
  onPinnedChange,
}: DesktopShortcutPopoverProps): ReactNode {
  const t = usePluginTranslator()
  const rawPrefs = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  const prefs = useMemo(
    () => preferencesOverride ?? parsePreferencesDoc(rawPrefs),
    [preferencesOverride, rawPrefs],
  )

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
    {
      tier: 'local',
      parse: parseDesktopShortcutPinned,
    },
  )
  const [searchQuery, setSearchQuery] = useState('')
  const [runningId, setRunningId] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const pinned = pinnedProp ?? persistedPinned
  const setPinned = useCallback(
    (next: boolean): void => {
      if (onPinnedChange) onPinnedChange(next)
      else setPersistedPinned(next)
    },
    [onPinnedChange, setPersistedPinned],
  )

  const sendSequenceRef = useRef(onSendSequence)
  sendSequenceRef.current = onSendSequence

  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (runnerRef.current === null) {
    runnerRef.current = createKeybindingRunner((seq) => sendSequenceRef.current(seq), {
      onStateChange: (active) => setRunningId(active),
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

  useEffect(() => {
    if (!popoverOpen) {
      setSearchQuery('')
    }
  }, [popoverOpen])

  const desktopBindings = useMemo(
    () => prefs.keybindings.filter((kb) => kb.showInDesktop !== false),
    [prefs.keybindings],
  )

  const filteredBindings = useMemo(
    () => desktopBindings.filter((kb) => matchesShortcutQuery(kb, searchQuery)),
    [desktopBindings, searchQuery],
  )

  const partitioned = useMemo(
    () => partitionKeybindingsByPreset(filteredBindings, activePresetId),
    [filteredBindings, activePresetId],
  )

  const flatOrderedBindings = useMemo(
    () => [...partitioned.recommended, ...partitioned.others],
    [partitioned],
  )

  const handleRunBinding = useCallback(
    (binding: TerminalKeybinding): void => {
      if (disabled) return
      if (binding.target === 'sendbox' && onInsertToSendBox) {
        const payload = extractKeybindingSendBoxText(binding)
        setPopoverOpen(false)
        onInsertToSendBox(payload)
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
    [disabled, onInsertToSendBox, setPopoverOpen, onReturnFocus],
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

  const renderBindingItem = (kb: TerminalKeybinding, flatIndex: number): ReactNode => {
    const isRunning = runningId === kb.id
    const summary = formatKeybindingStepsSummary(kb.steps)
    const redundant = isShortcutSummaryRedundant(kb.label, summary)
    const compactKbd = !redundant && isCompactShortcutKbd(kb.steps, summary)
    const isSendBoxTarget = kb.target === 'sendbox'
    return (
      <PopoverItem
        key={kb.id}
        ref={listNav.getItemRef(flatIndex)}
        disabled={disabled}
        active={isRunning || listNav.activeIndex === flatIndex}
        title={redundant ? kb.label : `${kb.label} — ${summary}`}
        icon={
          isRunning ? (
            <HelmxIcon name="loader" size={14} className="term-shortcut-running-spin" />
          ) : (
            resolveShortcutIcon(kb.icon)
          )
        }
        meta={!compactKbd && !redundant ? summary : undefined}
        trailing={
          isRunning ? (
            <Badge tone="accent">{t(TERMINAL_INPUT_COPY.runningMacro)}</Badge>
          ) : isSendBoxTarget ? (
            <Badge tone="neutral">{t(TERMINAL_INPUT_COPY.kbInsertIntoSendBoxBadge)}</Badge>
          ) : compactKbd ? (
            <Kbd size="sm">{summary}</Kbd>
          ) : undefined
        }
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => handleRunBinding(kb)}
      >
        {kb.label}
      </PopoverItem>
    )
  }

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
            subtitle={`${desktopBindings.length}`}
            divider
            trailing={
              <div className="term-shortcut-header-actions">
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
              {flatOrderedBindings.length === 0 ? (
                <EmptyState compact icon="search" title={t(TERMINAL_INPUT_COPY.shortcutDeckNoMatch)} />
              ) : (
                <div className="term-shortcut-popover-list">
                  {partitioned.hasScoped && partitioned.recommended.length > 0 && partitioned.others.length > 0 ? (
                    <div className="term-shortcut-section-label">
                      {t(TERMINAL_INPUT_COPY.kbRecommendedSection)}
                    </div>
                  ) : null}
                  {partitioned.recommended.map((kb, idx) => renderBindingItem(kb, idx))}
                  {partitioned.others.length > 0 ? (
                    <>
                      <div className="term-shortcut-section-label">
                        {t(TERMINAL_INPUT_COPY.kbOtherPresetsSection)}
                      </div>
                      {partitioned.others.map((kb, idx) =>
                        renderBindingItem(kb, partitioned.recommended.length + idx),
                      )}
                    </>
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
  preferencesOverride?: TerminalPreferencesDoc
  onSendSequence: (sequence: string) => void
  onInsertToSendBox?: (text: string) => void
  onOpenManager?: () => void
  onUnpin?: () => void
}

export function DesktopMacroStrip({
  disabled = false,
  activePresetId,
  preferencesOverride,
  onSendSequence,
  onInsertToSendBox,
  onOpenManager,
  onUnpin,
}: DesktopMacroStripProps): ReactNode {
  const t = usePluginTranslator()
  const rawPrefs = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  const prefs = useMemo(
    () => preferencesOverride ?? parsePreferencesDoc(rawPrefs),
    [preferencesOverride, rawPrefs],
  )
  const [runningId, setRunningId] = useState<string | null>(null)

  const sendSequenceRef = useRef(onSendSequence)
  sendSequenceRef.current = onSendSequence

  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (runnerRef.current === null) {
    runnerRef.current = createKeybindingRunner((seq) => sendSequenceRef.current(seq), {
      onStateChange: (active) => setRunningId(active),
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

  const orderedBindings = useMemo(() => {
    const desktopOnly = prefs.keybindings.filter((kb) => kb.showInDesktop !== false)
    const { recommended, others } = partitionKeybindingsByPreset(desktopOnly, activePresetId)
    return [...recommended, ...others]
  }, [prefs.keybindings, activePresetId])

  const handleRun = useCallback(
    (kb: TerminalKeybinding): void => {
      if (disabled) return
      if (kb.target === 'sendbox' && onInsertToSendBox) {
        onInsertToSendBox(extractKeybindingSendBoxText(kb))
        return
      }
      const runner = runnerRef.current
      if (!runner) return
      if (runner.activeId() === kb.id) {
        runner.cancel()
        return
      }
      void runner.run(kb)
    },
    [disabled, onInsertToSendBox],
  )

  return (
    <div
      className="term-desktop-macro-strip"
      role="toolbar"
      tabIndex={-1}
      aria-label={t(TERMINAL_INPUT_COPY.desktopShortcuts)}
      data-testid="terminal-desktop-macro-strip"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="term-desktop-macro-strip-chips">
        {orderedBindings.length === 0 ? (
          <span className="term-desktop-macro-strip-empty">
            {t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
          </span>
        ) : (
          orderedBindings.map((kb) => {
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
          })
        )}
      </div>
      <div className="term-desktop-macro-strip-aside">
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
// Unified Shortcuts & Mobile Keybar Manager (`TerminalShortcutsDrawer`)
// ---------------------------------------------------------------------------

export interface TerminalShortcutsDrawerProps {
  open: boolean
  inline?: boolean
  onClose: () => void
  initialTab?: TerminalShortcutsDrawerTab
  initialMode?: 'list' | 'create'
  preferencesOverride?: TerminalPreferencesDoc
  presets?: readonly TerminalPreset[]
}

export function TerminalShortcutsDrawer({
  open,
  inline,
  onClose,
  initialTab = 'macros',
  initialMode = 'list',
  preferencesOverride,
  presets,
}: TerminalShortcutsDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const rawPrefs = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  const prefs = useMemo(
    () => preferencesOverride ?? parsePreferencesDoc(rawPrefs),
    [preferencesOverride, rawPrefs],
  )

  const [activeTab, setActiveTab] = useState<TerminalShortcutsDrawerTab>(initialTab)
  const [listSearch, setListSearch] = useState('')
  const [editing, setEditing] = useState<'create' | TerminalKeybinding | null>(null)

  // Intent-first macro editor state
  const [editorMode, setEditorMode] = useState<MacroEditorMode>('command')
  const [commandDraft, setCommandDraft] = useState<MacroCommandDraft>({
    text: '',
    dispatch: 'execute',
  })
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
  const [presetIds, setPresetIds] = useState<string[]>([])

  // Multi-step sequence builder state
  const [recording, setRecording] = useState(false)
  const [pickerTab, setPickerTab] = useState<PickerTabId>('nav')
  const [modPrefix, setModPrefix] = useState<'C-' | 'M-'>('C-')
  const [textDraft, setTextDraft] = useState('')
  const [delayDraft, setDelayDraft] = useState('40')
  const [rawDraft, setRawDraft] = useState('')
  const [showRawBuilder, setShowRawBuilder] = useState(false)

  // Macro list drag-to-reorder state
  const [optimisticBindings, setOptimisticBindings] = useState<TerminalKeybinding[] | null>(null)
  const [macroDragIdx, setMacroDragIdx] = useState<number | null>(null)
  const [macroDragOverIdx, setMacroDragOverIdx] = useState<number | null>(null)
  const macroListRef = useRef<HTMLDivElement | null>(null)
  const macroPtrDragIdxRef = useRef<number | null>(null)
  const macroPtrOverIdxRef = useRef<number | null>(null)

  // Keybar tab draft & WYSIWYG preview tray state
  const [draftIds, setDraftIds] = useState<string[]>([])
  const [selectedKeybarId, setSelectedKeybarId] = useState<string | null>(null)
  const [keybarDragIdx, setKeybarDragIdx] = useState<number | null>(null)
  const [keybarDragOverIdx, setKeybarDragOverIdx] = useState<number | null>(null)
  const keybarTrayRef = useRef<HTMLDivElement | null>(null)
  const keybarPtrDragIdxRef = useRef<number | null>(null)
  const keybarPtrOverIdxRef = useRef<number | null>(null)
  const keybarPtrStartRef = useRef<{ x: number; y: number; moved: boolean } | null>(null)

  // Shared persistence & confirm dialogs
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
    (opts?: { pinMobile?: boolean }): void => {
      setActiveTab('macros')
      setEditing('create')
      setEditorMode('command')
      setCommandDraft({ text: '', dispatch: 'execute' })
      setChordDraft({ ctrl: false, alt: false, shift: false, key: '' })
      setSteps([])
      setSelectedStepIdx(null)
      setLabel('')
      setLabelTouched(false)
      setIcon('zap')
      setShowInDesktop(true)
      setPinToMobileBar(Boolean(opts?.pinMobile))
      setPresetIds([])
      setRecording(false)
      setPickerTab('nav')
      setTextDraft('')
      setDelayDraft('40')
      setRawDraft('')
      setShowRawBuilder(false)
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
      setPresetIds(binding.presetIds ? [...binding.presetIds] : [])
      setRecording(false)
      setPickerTab('nav')
      setTextDraft('')
      setDelayDraft('40')
      setRawDraft('')
      setShowRawBuilder(inferred.steps.some((s) => s.kind === 'raw'))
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
      setErrorMessage(null)
      setDeleteTarget(null)
      setConfirmResetMacrosOpen(false)
      setConfirmResetKeybarOpen(false)
      setRecording(false)
      setDraftIds([...prefs.mobileToolbarIds])
      setSelectedKeybarId(null)
      setKeybarDragIdx(null)
      setKeybarDragOverIdx(null)
      if (initialTab === 'macros' && initialMode === 'create') {
        openCreateEditor()
      } else {
        setEditing(null)
      }
    }
  }, [open, initialTab, initialMode, prefs.mobileToolbarIds, openCreateEditor])

  // Sync draftIds when server preferences update while user hasn't modified keybar tab yet.
  useEffect(() => {
    if (!open) return
    setDraftIds((prev) => {
      if (prev.length === 0 && prefs.mobileToolbarIds.length > 0 && activeTab !== 'keybar') {
        return [...prefs.mobileToolbarIds]
      }
      return prev
    })
  }, [open, activeTab, prefs.mobileToolbarIds])

  const appendSteps = useCallback((nextItems: readonly TerminalKeybindingStep[]): void => {
    if (nextItems.length === 0) return
    setSteps((prev) => {
      if (prev.length >= MAX_KEYBINDING_STEPS) return prev
      const remaining = MAX_KEYBINDING_STEPS - prev.length
      return [...prev, ...nextItems.slice(0, remaining)]
    })
  }, [])

  // Window-level capture listener while desktop chord recorder is active.
  useEffect(() => {
    if (!open || !editing || !recording || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isEditableTarget(document.activeElement)) return
      const step = keyboardEventToKeyStep(event)
      if (!step) return
      event.preventDefault()
      event.stopPropagation()
      if (editorMode === 'chord') {
        const inferred = inferMacroEditorDraft({ steps: [step] })
        if (inferred.mode === 'chord') {
          setChordDraft(inferred.chord)
        } else if (step.kind === 'text' && step.value.length === 1) {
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
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, editing, recording, editorMode, appendSteps])

  // Compute effective compiled steps + target for current Intent-First mode.
  const compiledMacro = useMemo((): {
    steps: TerminalKeybindingStep[]
    target: TerminalKeybindingTarget
  } => {
    if (editorMode === 'command') {
      return buildMacroStepsFromCommand(commandDraft)
    }
    if (editorMode === 'chord') {
      return { steps: buildMacroStepsFromChord(chordDraft), target: 'terminal' }
    }
    return { steps: steps.map((s) => ({ ...s })), target: 'terminal' }
  }, [editorMode, commandDraft, chordDraft, steps])

  const autoSuggestedLabel = useMemo(
    () => suggestMacroLabel(editorMode, commandDraft, chordDraft, compiledMacro.steps),
    [editorMode, commandDraft, chordDraft, compiledMacro.steps],
  )

  const effectiveLabel = labelTouched ? label : label || autoSuggestedLabel

  // Lossless mode switch: promote Command / Chord into Multi-Step sequence without losing draft.
  const handleModeChange = (nextMode: MacroEditorMode): void => {
    if (nextMode === editorMode) return
    setRecording(false)
    if (nextMode === 'sequence') {
      if (compiledMacro.steps.length > 0) {
        setSteps(compiledMacro.steps)
      }
      setSelectedStepIdx(null)
    } else if (nextMode === 'command' && editorMode === 'sequence' && steps.length > 0) {
      const inferred = inferMacroEditorDraft({ steps })
      if (inferred.mode === 'command') {
        setCommandDraft(inferred.command)
      } else {
        const textOnly = extractKeybindingSendBoxText({
          id: 'tmp',
          label: 'tmp',
          steps,
        })
        if (textOnly !== '') {
          setCommandDraft((prev) => ({ ...prev, text: textOnly }))
        }
      }
    } else if (nextMode === 'chord' && editorMode === 'sequence' && steps.length > 0) {
      const inferred = inferMacroEditorDraft({ steps })
      if (inferred.mode === 'chord') {
        setChordDraft(inferred.chord)
      }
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
      ...(presetIds.length > 0 ? { presetIds } : {}),
      ...(compiledMacro.target === 'sendbox' ? { target: 'sendbox' } : {}),
      ...(editing !== 'create' && editing?.builtin ? { builtin: true } : {}),
    }

    const exists = prefs.keybindings.some((item) => item.id === nextItem.id)
    const nextKeybindings = exists
      ? prefs.keybindings.map((item) => (item.id === nextItem.id ? nextItem : item))
      : [...prefs.keybindings, nextItem]

    const toolbarToken = `kb:${nextItem.id}`
    const currentlyPinned = prefs.mobileToolbarIds.includes(toolbarToken)
    let nextToolbarIds: string[] | undefined
    if (pinToMobileBar && !currentlyPinned) {
      nextToolbarIds = [...prefs.mobileToolbarIds, toolbarToken]
    } else if (!pinToMobileBar && currentlyPinned) {
      nextToolbarIds = prefs.mobileToolbarIds.filter((id) => id !== toolbarToken)
    }

    const ok = await persistPreferences({
      keybindings: nextKeybindings,
      ...(nextToolbarIds !== undefined ? { mobileToolbarIds: nextToolbarIds } : {}),
    })
    if (ok) {
      if (nextToolbarIds !== undefined) {
        setDraftIds(nextToolbarIds)
      }
      setRecording(false)
      setEditing(null)
    }
  }

  const handleReorderMacros = async (from: number, to: number): Promise<void> => {
    if (from === to || saving) return
    const nextList = moveArrayItem(displayedBindings, from, to)
    setOptimisticBindings(nextList)
    const ok = await persistPreferences({ keybindings: nextList })
    if (!ok) {
      setOptimisticBindings(null)
    }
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
      if (editing !== 'create' && editing?.id === targetId) {
        setEditing(null)
      }
    }
  }

  const handleConfirmResetMacros = async (): Promise<void> => {
    if (saving) return
    const defaults = DEFAULT_AGENT_KEYBINDINGS.map((kb) => ({
      ...kb,
      steps: kb.steps.map((s) => ({ ...s })),
    }))
    const ok = await persistPreferences({ keybindings: defaults })
    if (ok) {
      setConfirmResetMacrosOpen(false)
    }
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

  const handleMoveSelectedStep = (delta: -1 | 1): void => {
    if (selectedStepIdx === null) return
    const nextIdx = selectedStepIdx + delta
    if (nextIdx < 0 || nextIdx >= steps.length) return
    setSteps((prev) => moveArrayItem(prev, selectedStepIdx, nextIdx))
    setSelectedStepIdx(nextIdx)
  }

  const handleDeleteSelectedStep = (): void => {
    if (selectedStepIdx === null) return
    setSteps((prev) => prev.filter((_, idx) => idx !== selectedStepIdx))
    setSelectedStepIdx(null)
  }

  const handleUpdateSelectedStepValue = (nextValue: string): void => {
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
  }

  // Macro list pointer-capture drag reorder
  const handleMacroHandlePointerDown = (
    index: number,
    e: ReactPointerEvent<HTMLButtonElement>,
  ): void => {
    if (listSearch.trim() !== '' || (e.pointerType === 'mouse' && e.button !== 0)) return
    e.preventDefault()
    macroPtrDragIdxRef.current = index
    macroPtrOverIdxRef.current = index
    setMacroDragIdx(index)
    setMacroDragOverIdx(index)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* ignore synthetic pointer capture errors */
    }
  }

  const handleMacroHandlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const startIdx = macroPtrDragIdxRef.current
    if (startIdx === null || !macroListRef.current) return
    const rows = macroListRef.current.querySelectorAll<HTMLElement>('[data-macro-row-index]')
    let targetIdx = startIdx
    for (const row of rows) {
      const rect = row.getBoundingClientRect()
      if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
        const parsed = Number(row.getAttribute('data-macro-row-index'))
        if (Number.isInteger(parsed)) {
          targetIdx = parsed
          break
        }
      }
    }
    if (macroPtrOverIdxRef.current !== targetIdx) {
      macroPtrOverIdxRef.current = targetIdx
      setMacroDragOverIdx(targetIdx)
    }
  }

  const handleMacroHandlePointerEnd = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const fromIdx = macroPtrDragIdxRef.current
    const toIdx = macroPtrOverIdxRef.current
    macroPtrDragIdxRef.current = null
    macroPtrOverIdxRef.current = null
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      /* ignore */
    }
    setMacroDragIdx(null)
    setMacroDragOverIdx(null)
    if (fromIdx !== null && toIdx !== null && fromIdx !== toIdx) {
      void handleReorderMacros(fromIdx, toIdx)
    }
  }

  // Keybar tab helpers (WYSIWYG preview tray)
  const activeKeybarSet = useMemo(() => new Set(draftIds), [draftIds])
  const keybarDirty = useMemo(
    () => !sameStringArray(draftIds, prefs.mobileToolbarIds),
    [draftIds, prefs.mobileToolbarIds],
  )
  const toolAndModItems = useMemo(
    () =>
      BUILTIN_MOBILE_TOOLBAR_ITEMS.filter(
        (item) => item.category === 'tool' || item.category === 'modifier',
      ),
    [],
  )
  const terminalKeyItems = useMemo(
    () => BUILTIN_MOBILE_TOOLBAR_ITEMS.filter((item) => item.category === 'key'),
    [],
  )

  const toggleKeybarItem = (id: string): void => {
    setDraftIds((prev) => {
      if (prev.includes(id)) {
        if (selectedKeybarId === id) setSelectedKeybarId(null)
        return prev.filter((item) => item !== id)
      }
      return [...prev, id]
    })
  }

  const moveKeybarItem = (index: number, delta: -1 | 1): void => {
    const nextIdx = index + delta
    if (nextIdx < 0 || nextIdx >= draftIds.length) return
    setDraftIds((prev) => moveArrayItem(prev, index, nextIdx))
  }

  const handleKeybarDragStart = (index: number, e: DragEvent<HTMLButtonElement>): void => {
    setKeybarDragIdx(index)
    try {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', String(index))
    } catch {
      /* ignore */
    }
  }

  const handleKeybarDragOver = (index: number, e: DragEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    if (keybarDragOverIdx !== index) setKeybarDragOverIdx(index)
  }

  const handleKeybarDrop = (targetIndex: number, e: DragEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    if (keybarDragIdx !== null && keybarDragIdx !== targetIndex) {
      setDraftIds((prev) => moveArrayItem(prev, keybarDragIdx, targetIndex))
    }
    setKeybarDragIdx(null)
    setKeybarDragOverIdx(null)
  }

  // 2D touch drag reorder on preview keycaps (only enters drag after >8px move so taps select cleanly).
  const handleKeybarCapPointerDown = (
    index: number,
    e: ReactPointerEvent<HTMLButtonElement>,
  ): void => {
    if (e.pointerType === 'mouse') return
    keybarPtrDragIdxRef.current = index
    keybarPtrOverIdxRef.current = index
    keybarPtrStartRef.current = { x: e.clientX, y: e.clientY, moved: false }
  }

  const handleKeybarCapPointerMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const startIdx = keybarPtrDragIdxRef.current
    const startPos = keybarPtrStartRef.current
    if (startIdx === null || !startPos || !keybarTrayRef.current) return
    if (!startPos.moved) {
      if (Math.abs(e.clientX - startPos.x) < 8 && Math.abs(e.clientY - startPos.y) < 8) return
      startPos.moved = true
      setKeybarDragIdx(startIdx)
      setKeybarDragOverIdx(startIdx)
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
    }
    const caps = keybarTrayRef.current.querySelectorAll<HTMLElement>('[data-keybar-preview-index]')
    for (const cap of caps) {
      const rect = cap.getBoundingClientRect()
      if (
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom
      ) {
        const parsed = Number(cap.getAttribute('data-keybar-preview-index'))
        if (Number.isInteger(parsed) && keybarPtrOverIdxRef.current !== parsed) {
          keybarPtrOverIdxRef.current = parsed
          setKeybarDragOverIdx(parsed)
        }
        break
      }
    }
  }

  const handleKeybarCapPointerEnd = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const fromIdx = keybarPtrDragIdxRef.current
    const toIdx = keybarPtrOverIdxRef.current
    const moved = keybarPtrStartRef.current?.moved === true
    keybarPtrDragIdxRef.current = null
    keybarPtrOverIdxRef.current = null
    keybarPtrStartRef.current = null
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      /* ignore */
    }
    setKeybarDragIdx(null)
    setKeybarDragOverIdx(null)
    if (moved && fromIdx !== null && toIdx !== null && fromIdx !== toIdx) {
      setDraftIds((prev) => moveArrayItem(prev, fromIdx, toIdx))
    }
  }

  const handleSaveKeybar = async (): Promise<void> => {
    if (saving) return
    const ok = await persistPreferences({ mobileToolbarIds: draftIds })
    if (ok) {
      onClose()
    }
  }

  const handleConfirmResetKeybar = async (): Promise<void> => {
    if (saving) return
    const defaults = [...DEFAULT_MOBILE_TOOLBAR_IDS]
    setDraftIds(defaults)
    setSelectedKeybarId(null)
    setConfirmResetKeybarOpen(false)
    await persistPreferences({ mobileToolbarIds: defaults })
  }

  const filteredList = useMemo(
    () =>
      displayedBindings
        .map((kb, originalIndex) => ({ kb, originalIndex }))
        .filter(({ kb }) => matchesShortcutQuery(kb, listSearch)),
    [displayedBindings, listSearch],
  )

  const selectedKeybarIdx =
    selectedKeybarId !== null ? draftIds.indexOf(selectedKeybarId) : -1
  const selectedKeybarResolved =
    selectedKeybarId !== null ? resolveMobileToolbarItem(selectedKeybarId, prefs.keybindings) : null

  const isEditing = activeTab === 'macros' && editing !== null
  const isEditingExisting = isEditing && editing !== 'create'
  const canSaveMacro = !saving && effectiveLabel.trim() !== '' && compiledMacro.steps.length > 0

  const handleEditorKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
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
          <div className="term-kb-drawer-footer">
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
            <div className="term-kb-drawer-spacer" />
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
          <div className="term-kb-drawer-footer">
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
            <div className="term-kb-drawer-spacer" />
            <Button
              variant="primary"
              size="sm"
              icon="plus"
              disabled={saving}
              data-testid="terminal-kb-new-btn"
              onClick={() => openCreateEditor()}
            >
              {t(TERMINAL_INPUT_COPY.kbNewButton)}
            </Button>
          </div>
        ) : (
          <div className="term-kb-drawer-footer">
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
            <div className="term-kb-drawer-spacer" />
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
            displayedBindings.length === 0 ? (
              <EmptyState
                compact
                icon="zap"
                title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
                action={
                  <Button variant="primary" size="sm" icon="plus" onClick={() => openCreateEditor()}>
                    {t(TERMINAL_INPUT_COPY.kbNewButton)}
                  </Button>
                }
              />
            ) : (
              <Stack gap="sm">
                <SearchBox
                  surface="subtle"
                  size="sm"
                  value={listSearch}
                  onChange={setListSearch}
                  placeholder={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)}
                  ariaLabel={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)}
                />
                {filteredList.length === 0 ? (
                  <EmptyState
                    compact
                    icon="search"
                    title={t(TERMINAL_INPUT_COPY.shortcutDeckNoMatch)}
                  />
                ) : (
                  <div ref={macroListRef}>
                    <List label={t(TERMINAL_INPUT_COPY.kbManagerTitle)}>
                      {filteredList.map(({ kb, originalIndex }) => {
                        const summary = formatKeybindingStepsSummary(kb.steps)
                        const redundant = isShortcutSummaryRedundant(kb.label, summary)
                        const compactKbd = !redundant && isCompactShortcutKbd(kb.steps, summary)
                        const pinnedOnBar = mobileBarSet.has(`kb:${kb.id}`)
                        const canDrag = listSearch.trim() === '' && !saving
                        return (
                          <div
                            key={kb.id}
                            draggable={canDrag}
                            data-macro-row-index={originalIndex}
                            onDragStart={(e) => {
                              if (!canDrag) return
                              setMacroDragIdx(originalIndex)
                              try {
                                e.dataTransfer.effectAllowed = 'move'
                                e.dataTransfer.setData('text/plain', String(originalIndex))
                              } catch {
                                /* ignore */
                              }
                            }}
                            onDragOver={(e) => {
                              if (!canDrag) return
                              e.preventDefault()
                              if (macroDragOverIdx !== originalIndex) setMacroDragOverIdx(originalIndex)
                            }}
                            onDrop={(e) => {
                              if (!canDrag) return
                              e.preventDefault()
                              const from = macroDragIdx
                              setMacroDragIdx(null)
                              setMacroDragOverIdx(null)
                              if (from !== null && from !== originalIndex) {
                                void handleReorderMacros(from, originalIndex)
                              }
                            }}
                            onDragEnd={() => {
                              setMacroDragIdx(null)
                              setMacroDragOverIdx(null)
                            }}
                            className={`term-toolbar-mgr-drag term-macro-drag-item${macroDragOverIdx === originalIndex ? ' term-toolbar-mgr-drag--over' : ''}`}
                          >
                            {canDrag ? (
                              <button
                                type="button"
                                className="term-toolbar-drag-handle term-macro-drag-handle"
                                aria-label={t(TERMINAL_INPUT_COPY.toolbarActiveHint)}
                                onPointerDown={(e) => handleMacroHandlePointerDown(originalIndex, e)}
                                onPointerMove={handleMacroHandlePointerMove}
                                onPointerUp={handleMacroHandlePointerEnd}
                                onPointerCancel={handleMacroHandlePointerEnd}
                              >
                                <HelmxIcon name="grip-vertical" size={13} />
                              </button>
                            ) : null}
                            <ListRow
                              className="term-macro-drag-row"
                              leading={<HelmxIcon name={resolveShortcutIcon(kb.icon)} size={14} />}
                              title={kb.label}
                              meta={
                                compactKbd ? (
                                  <Kbd size="sm">{summary}</Kbd>
                                ) : !redundant ? (
                                  <span className="term-kb-summary mono" title={summary}>
                                    {summary}
                                  </span>
                                ) : undefined
                              }
                              trailing={
                                pinnedOnBar || kb.target === 'sendbox' ? (
                                  <div className="term-macro-row-badges">
                                    {pinnedOnBar ? (
                                      <Badge tone="accent">
                                        {t(TERMINAL_INPUT_COPY.kbOnMobileBarBadge)}
                                      </Badge>
                                    ) : null}
                                    {kb.target === 'sendbox' ? (
                                      <Badge tone="neutral">
                                        {t(TERMINAL_INPUT_COPY.kbInsertIntoSendBoxBadge)}
                                      </Badge>
                                    ) : null}
                                  </div>
                                ) : undefined
                              }
                              onSelect={() => openEditEditor(kb)}
                              actions={
                                <IconButton
                                  variant="ghost"
                                  size="xs"
                                  icon="trash-2"
                                  label={t(TERMINAL_INPUT_COPY.kbDelete)}
                                  disabled={saving}
                                  onClick={() => setDeleteTarget(kb)}
                                />
                              }
                            />
                          </div>
                        )
                      })}
                    </List>
                  </div>
                )}
              </Stack>
            )
          ) : activeTab === 'macros' && isEditing ? (
            <Stack gap="md">
              {/* Back-to-list navigation row */}
              <div className="term-kb-back-row">
                <Button
                  variant="inline"
                  size="xs"
                  icon="chevron-left"
                  data-testid="terminal-kb-back-btn"
                  onClick={() => {
                    setRecording(false)
                    setEditing(null)
                  }}
                >
                  {t(TERMINAL_INPUT_COPY.kbBackToList)}
                </Button>
              </div>

              {/* Quick templates ONLY when creating a new macro */}
              {!isEditingExisting ? (
                <Card variant="subtle">
                  <Stack gap="sm">
                    <span className="text-muted">{t(TERMINAL_INPUT_COPY.kbQuickTemplates)}</span>
                    <div className="term-kb-templates">
                      {KEYBINDING_QUICK_TEMPLATES.map((tpl) => (
                        <Button
                          key={tpl.id}
                          variant="secondary"
                          size="xs"
                          icon={tpl.icon}
                          onClick={() => applyTemplate(tpl)}
                        >
                          {tpl.label}
                        </Button>
                      ))}
                    </div>
                  </Stack>
                </Card>
              ) : null}

              {/* Intent-First 3-Mode Selector */}
              <Field label={t(TERMINAL_INPUT_COPY.kbModeField)} htmlFor={false}>
                <SegmentedControl<MacroEditorMode>
                  size="sm"
                  value={editorMode}
                  onValueChange={handleModeChange}
                  items={[
                    { value: 'command', label: t(TERMINAL_INPUT_COPY.kbModeCommand) },
                    { value: 'chord', label: t(TERMINAL_INPUT_COPY.kbModeChord) },
                    { value: 'sequence', label: t(TERMINAL_INPUT_COPY.kbModeSequence) },
                  ]}
                />
              </Field>

              {/* Mode 1: Command / Text */}
              {editorMode === 'command' ? (
                <Card variant="subtle">
                  <Stack gap="md">
                    <Field label={t(TERMINAL_INPUT_COPY.kbTextInput)} required>
                      <Textarea
                        mono
                        rows={2}
                        value={commandDraft.text}
                        placeholder={t(TERMINAL_INPUT_COPY.kbCommandPlaceholder)}
                        data-testid="terminal-kb-command-input"
                        onChange={(e) =>
                          setCommandDraft((prev) => ({ ...prev, text: e.target.value }))
                        }
                      />
                    </Field>
                    <Field label={t(TERMINAL_INPUT_COPY.kbTargetField)} htmlFor={false}>
                      <SegmentedControl<MacroCommandDispatchMode>
                        size="sm"
                        value={commandDraft.dispatch}
                        onValueChange={(next) =>
                          setCommandDraft((prev) => ({ ...prev, dispatch: next }))
                        }
                        items={[
                          { value: 'execute', label: t(TERMINAL_INPUT_COPY.kbDispatchExecute) },
                          { value: 'insert', label: t(TERMINAL_INPUT_COPY.kbDispatchInsert) },
                          { value: 'sendbox', label: t(TERMINAL_INPUT_COPY.kbDispatchSendBox) },
                        ]}
                      />
                    </Field>
                  </Stack>
                </Card>
              ) : editorMode === 'chord' ? (
                /* Mode 2: Key Chord (Touch-friendly + desktop capture) */
                <Card variant="subtle">
                  <Stack gap="sm">
                    <div className="term-kb-inline-row">
                      <strong>{t(TERMINAL_INPUT_COPY.kbChordModifiersLabel)}</strong>
                      <div className="term-kb-drawer-spacer" />
                      {formatMacroChordLabel(chordDraft) !== '' ? (
                        <Kbd size="md">{formatMacroChordLabel(chordDraft)}</Kbd>
                      ) : null}
                      {!isCoarsePointer ? (
                        <Button
                          variant={recording ? 'primary' : 'secondary'}
                          size="xs"
                          icon="key"
                          aria-pressed={recording}
                          onClick={() => {
                            setRecording((prev) => {
                              const next = !prev
                              if (next && document.activeElement instanceof HTMLElement) {
                                document.activeElement.blur()
                              }
                              return next
                            })
                          }}
                        >
                          {recording
                            ? t(TERMINAL_INPUT_COPY.kbRecordListening)
                            : t(TERMINAL_INPUT_COPY.kbRecordStart)}
                        </Button>
                      ) : null}
                    </div>
                    <div className="term-toolbar-mgr-chips">
                      {(['ctrl', 'alt', 'shift'] as const).map((mod) => {
                        const active = chordDraft[mod]
                        const modLabel = mod === 'ctrl' ? 'Ctrl' : mod === 'alt' ? 'Alt' : 'Shift'
                        return (
                          <button
                            key={mod}
                            type="button"
                            aria-pressed={active}
                            className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                            onClick={() =>
                              setChordDraft((prev) => ({ ...prev, [mod]: !prev[mod] }))
                            }
                          >
                            <HelmxIcon name={active ? 'check' : 'plus'} size={12} />
                            <span>{modLabel}</span>
                          </button>
                        )
                      })}
                    </div>
                    <Field label={t(TERMINAL_INPUT_COPY.kbChordKeyLabel)} htmlFor={false}>
                      <Stack gap="xs">
                        <Input
                          size="sm"
                          mono
                          value={chordDraft.key.length === 1 ? chordDraft.key : ''}
                          placeholder={t(TERMINAL_INPUT_COPY.kbChordCharPlaceholder)}
                          data-testid="terminal-kb-chord-char"
                          onChange={(e) => {
                            const raw = e.target.value
                            const ch = raw.slice(-1)
                            setChordDraft((prev) => ({ ...prev, key: ch }))
                          }}
                        />
                        <div className="term-kb-key-grid">
                          {CHORD_BASE_KEY_OPTIONS.map((opt) => {
                            const active = chordDraft.key === opt.key
                            return (
                              <button
                                key={opt.key}
                                type="button"
                                aria-pressed={active}
                                className={`term-kb-picker-key${active ? ' term-kb-picker-key--active' : ''}`}
                                onClick={() => setChordDraft((prev) => ({ ...prev, key: opt.key }))}
                              >
                                {opt.label}
                              </button>
                            )
                          })}
                        </div>
                      </Stack>
                    </Field>
                  </Stack>
                </Card>
              ) : (
                /* Mode 3: Multi-Step Sequence (with inline step editing) */
                <>
                  <Card variant="subtle">
                    <Stack gap="sm">
                      <div className="term-kb-inline-row">
                        <span>
                          {t(TERMINAL_INPUT_COPY.kbStepsTitle)} ({steps.length}/{MAX_KEYBINDING_STEPS})
                        </span>
                        <div className="term-kb-drawer-spacer" />
                        {!isCoarsePointer ? (
                          <Button
                            variant={recording ? 'primary' : 'secondary'}
                            size="xs"
                            icon="key"
                            aria-pressed={recording}
                            onClick={() => {
                              setRecording((prev) => {
                                const next = !prev
                                if (next && document.activeElement instanceof HTMLElement) {
                                  document.activeElement.blur()
                                }
                                return next
                              })
                            }}
                          >
                            {recording
                              ? t(TERMINAL_INPUT_COPY.kbRecordListening)
                              : t(TERMINAL_INPUT_COPY.kbRecordStart)}
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={steps.length === 0}
                          onClick={() => {
                            setSteps([])
                            setSelectedStepIdx(null)
                          }}
                        >
                          {t(TERMINAL_INPUT_COPY.kbClearSteps)}
                        </Button>
                      </div>

                      <div className="term-kb-timeline" data-testid="terminal-kb-timeline">
                        {steps.length === 0 ? (
                          <span className="text-muted">{t(TERMINAL_INPUT_COPY.kbStepsEmpty)}</span>
                        ) : (
                          steps.map((step, idx) => {
                            const formatted = formatKeybindingStep(step)
                            const chipTitle =
                              step.kind === 'text' && step.value.length > 20 ? step.value : formatted
                            return (
                              <Fragment key={`${idx}-${step.kind}-${step.value}`}>
                                {idx > 0 ? (
                                  <span className="term-kb-step-arrow" aria-hidden="true">
                                    →
                                  </span>
                                ) : null}
                                <button
                                  type="button"
                                  className={`term-kb-step-chip${selectedStepIdx === idx ? ' term-kb-step-chip--selected' : ''}${step.kind === 'delay' ? ' term-kb-step-chip--delay' : ''}`}
                                  aria-pressed={selectedStepIdx === idx}
                                  title={chipTitle}
                                  onClick={() =>
                                    setSelectedStepIdx(selectedStepIdx === idx ? null : idx)
                                  }
                                >
                                  <span className="term-kb-step-chip-label">{formatted}</span>
                                </button>
                              </Fragment>
                            )
                          })
                        )}
                      </div>

                      {selectedStepIdx !== null && steps[selectedStepIdx]
                        ? (() => {
                            const selectedStep = steps[selectedStepIdx]!
                            const formattedSelected = formatKeybindingStep(selectedStep)
                            const barText = `#${selectedStepIdx + 1} · ${formattedSelected}`
                            const barTitle =
                              selectedStep.kind === 'text' && selectedStep.value.length > 20
                                ? `#${selectedStepIdx + 1} · ${selectedStep.value}`
                                : barText
                            const isEditableStep =
                              selectedStep.kind === 'text' ||
                              selectedStep.kind === 'delay' ||
                              selectedStep.kind === 'raw'
                            return (
                              <Stack gap="xs">
                                <div className="term-kb-step-bar">
                                  <span className="mono term-kb-step-bar-label" title={barTitle}>
                                    {barText}
                                  </span>
                                  <div className="term-kb-inline-row term-kb-step-bar-actions">
                                    <IconButton
                                      variant="ghost"
                                      size="xs"
                                      icon="arrow-left"
                                      label={t(TERMINAL_INPUT_COPY.kbMoveLeft)}
                                      disabled={selectedStepIdx === 0}
                                      onClick={() => handleMoveSelectedStep(-1)}
                                    />
                                    <IconButton
                                      variant="ghost"
                                      size="xs"
                                      icon="arrow-right"
                                      label={t(TERMINAL_INPUT_COPY.kbMoveRight)}
                                      disabled={selectedStepIdx === steps.length - 1}
                                      onClick={() => handleMoveSelectedStep(1)}
                                    />
                                    <IconButton
                                      variant="ghost"
                                      size="xs"
                                      icon="trash-2"
                                      label={t(TERMINAL_INPUT_COPY.kbDelete)}
                                      onClick={handleDeleteSelectedStep}
                                    />
                                  </div>
                                </div>
                                {isEditableStep ? (
                                  <Input
                                    size="sm"
                                    mono
                                    aria-label={t(TERMINAL_INPUT_COPY.kbStepEditValue)}
                                    value={
                                      selectedStep.kind === 'delay'
                                        ? String(getStepDelayMs(selectedStep))
                                        : selectedStep.value
                                    }
                                    onChange={(e) => handleUpdateSelectedStepValue(e.target.value)}
                                  />
                                ) : null}
                              </Stack>
                            )
                          })()
                        : null}
                    </Stack>
                  </Card>

                  <Card variant="subtle">
                    <Stack gap="sm">
                      <SegmentedControl<PickerTabId>
                        size="sm"
                        value={pickerTab}
                        onValueChange={setPickerTab}
                        items={[
                          { value: 'nav', label: t(TERMINAL_INPUT_COPY.kbTabNav) },
                          { value: 'mod', label: t(TERMINAL_INPUT_COPY.kbTabMod) },
                          { value: 'fn', label: t(TERMINAL_INPUT_COPY.kbTabFn) },
                          { value: 'text', label: t(TERMINAL_INPUT_COPY.kbTabAdvanced) },
                        ]}
                      />

                      {pickerTab === 'nav' ? (
                        <div className="term-kb-key-grid">
                          {NAV_PICKER_KEYS.map((item) => (
                            <button
                              key={item.key}
                              type="button"
                              className="term-kb-picker-key"
                              onClick={() => appendSteps([{ kind: 'key', value: item.key }])}
                            >
                              {item.label}
                            </button>
                          ))}
                        </div>
                      ) : pickerTab === 'fn' ? (
                        <div className="term-kb-key-grid">
                          {FN_PICKER_KEYS.map((fnKey) => (
                            <button
                              key={fnKey}
                              type="button"
                              className="term-kb-picker-key"
                              onClick={() => appendSteps([{ kind: 'key', value: fnKey }])}
                            >
                              {fnKey}
                            </button>
                          ))}
                        </div>
                      ) : pickerTab === 'mod' ? (
                        <Stack gap="sm">
                          <SegmentedControl<'C-' | 'M-'>
                            size="sm"
                            value={modPrefix}
                            onValueChange={setModPrefix}
                            items={[
                              { value: 'C-', label: 'Ctrl (C-)' },
                              { value: 'M-', label: 'Alt (M-)' },
                            ]}
                          />
                          <div className="term-kb-key-grid">
                            {ALPHA_LETTERS.map((ch) => (
                              <button
                                key={ch}
                                type="button"
                                className="term-kb-picker-key"
                                onClick={() =>
                                  appendSteps([{ kind: 'key', value: `${modPrefix}${ch}` }])
                                }
                              >
                                {modPrefix === 'C-' ? `^${ch.toUpperCase()}` : `M-${ch}`}
                              </button>
                            ))}
                          </div>
                        </Stack>
                      ) : (
                        <Stack gap="sm">
                          <Field label={t(TERMINAL_INPUT_COPY.kbTextInput)}>
                            <div className="term-kb-inline-row">
                              <div className="term-kb-inline-grow">
                                <Input
                                  size="sm"
                                  mono
                                  value={textDraft}
                                  placeholder={t(TERMINAL_INPUT_COPY.kbTextPlaceholder)}
                                  onChange={(e) => setTextDraft(e.target.value)}
                                />
                              </div>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={textDraft === ''}
                                onClick={() => {
                                  appendSteps([{ kind: 'text', value: textDraft }])
                                  setTextDraft('')
                                }}
                              >
                                {t(TERMINAL_INPUT_COPY.kbAddText)}
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={textDraft === ''}
                                onClick={() => {
                                  appendSteps([
                                    { kind: 'text', value: textDraft },
                                    { kind: 'delay', value: '40', delayMs: 40 },
                                    { kind: 'key', value: 'Enter' },
                                  ])
                                  setTextDraft('')
                                }}
                              >
                                {t(TERMINAL_INPUT_COPY.kbAddTextEnter)}
                              </Button>
                            </div>
                          </Field>

                          <Field label={t(TERMINAL_INPUT_COPY.kbDelayLabel)}>
                            <div className="term-kb-inline-row">
                              {DELAY_PRESETS_MS.map((ms) => (
                                <Button
                                  key={ms}
                                  variant="secondary"
                                  size="xs"
                                  onClick={() =>
                                    appendSteps([{ kind: 'delay', value: String(ms), delayMs: ms }])
                                  }
                                >
                                  {ms}ms
                                </Button>
                              ))}
                              <Input
                                size="sm"
                                mono
                                value={delayDraft}
                                onChange={(e) => setDelayDraft(e.target.value)}
                              />
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => {
                                  const ms = clampDelayMs(delayDraft)
                                  appendSteps([{ kind: 'delay', value: String(ms), delayMs: ms }])
                                }}
                              >
                                {t(TERMINAL_INPUT_COPY.kbAddDelay)}
                              </Button>
                            </div>
                          </Field>

                          <div>
                            <Button
                              variant="inline"
                              size="xs"
                              icon={showRawBuilder ? 'chevron-down' : 'chevron-right'}
                              onClick={() => setShowRawBuilder((prev) => !prev)}
                            >
                              {t(TERMINAL_INPUT_COPY.kbAdvancedRawToggle)}
                            </Button>
                          </div>

                          {showRawBuilder ? (
                            <Field label={t(TERMINAL_INPUT_COPY.kbRawLabel)}>
                              <div className="term-kb-inline-row">
                                <div className="term-kb-inline-grow">
                                  <Input
                                    size="sm"
                                    mono
                                    value={rawDraft}
                                    placeholder={t(TERMINAL_INPUT_COPY.kbRawPlaceholder)}
                                    onChange={(e) => setRawDraft(e.target.value)}
                                  />
                                </div>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={rawDraft.trim() === ''}
                                  onClick={() => {
                                    appendSteps([{ kind: 'raw', value: rawDraft.trim() }])
                                    setRawDraft('')
                                  }}
                                >
                                  {t(TERMINAL_INPUT_COPY.kbAddRaw)}
                                </Button>
                              </div>
                            </Field>
                          ) : null}
                        </Stack>
                      )}
                    </Stack>
                  </Card>
                </>
              )}

              {/* Name, Icon, Placement & Preset Scope */}
              <Field label={t(TERMINAL_INPUT_COPY.kbLabelField)} required>
                <Input
                  size="md"
                  value={labelTouched ? label : effectiveLabel}
                  placeholder={t(TERMINAL_INPUT_COPY.kbLabelPlaceholder)}
                  data-testid="terminal-kb-label-input"
                  onChange={(e) => {
                    setLabelTouched(true)
                    setLabel(e.target.value)
                  }}
                />
              </Field>

              <Field label={t(TERMINAL_INPUT_COPY.kbIconField)} htmlFor={false}>
                <div
                  className="term-kb-icon-picker"
                  role="radiogroup"
                  aria-label={t(TERMINAL_INPUT_COPY.kbIconField)}
                >
                  {SHORTCUT_ICON_OPTIONS.map((iconName) => {
                    const selected = icon === iconName
                    return (
                      <IconButton
                        key={iconName}
                        variant={selected ? 'secondary' : 'ghost'}
                        size="sm"
                        icon={iconName}
                        active={selected}
                        aria-pressed={selected}
                        label={iconName}
                        onClick={() => setIcon(iconName)}
                      />
                    )
                  })}
                </div>
              </Field>

              <Card variant="subtle">
                <Stack gap="sm">
                  <div className="term-kb-switch-row">
                    <span>{t(TERMINAL_INPUT_COPY.kbPinToMobileKeybar)}</span>
                    <Switch
                      checked={pinToMobileBar}
                      onChange={setPinToMobileBar}
                      aria-label={t(TERMINAL_INPUT_COPY.kbPinToMobileKeybar)}
                    />
                  </div>
                  <div className="term-kb-switch-row">
                    <span>{t(TERMINAL_INPUT_COPY.kbShowInDesktop)}</span>
                    <Switch
                      checked={showInDesktop}
                      onChange={setShowInDesktop}
                      aria-label={t(TERMINAL_INPUT_COPY.kbShowInDesktop)}
                    />
                  </div>
                </Stack>
              </Card>

              {presets && presets.length > 0 ? (
                <Field label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)} htmlFor={false}>
                  <Stack gap="xs">
                    <div className="term-toolbar-mgr-chips">
                      {presets.map((p) => {
                        const active = presetIds.includes(p.id)
                        return (
                          <button
                            key={p.id}
                            type="button"
                            aria-pressed={active}
                            className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                            onClick={() =>
                              setPresetIds((prev) =>
                                prev.includes(p.id)
                                  ? prev.filter((item) => item !== p.id)
                                  : [...prev, p.id],
                              )
                            }
                          >
                            <HelmxIcon name={active ? 'check' : 'plus'} size={12} />
                            <span>{p.name}</span>
                          </button>
                        )
                      })}
                    </div>
                    {presetIds.length === 0 ? (
                      <span className="text-muted">{t(TERMINAL_INPUT_COPY.kbPresetScopeAll)}</span>
                    ) : null}
                  </Stack>
                </Field>
              ) : null}
            </Stack>
          ) : (
            /* Tab 2: Mobile Keybar (WYSIWYG Wrapping Preview Tray + Localized Library) */
            <Stack gap="md">
              <Card variant="subtle">
                <Stack gap="sm">
                  <div className="term-kb-inline-row">
                    <strong>
                      {t(TERMINAL_INPUT_COPY.toolbarActiveSection)} ({draftIds.length})
                    </strong>
                    <span className="text-muted">{t(TERMINAL_INPUT_COPY.toolbarActiveHint)}</span>
                  </div>

                  {draftIds.length === 0 ? (
                    <EmptyState
                      compact
                      icon="sliders"
                      title={t(TERMINAL_INPUT_COPY.toolbarActiveEmpty)}
                    />
                  ) : (
                    <div
                      ref={keybarTrayRef}
                      className="term-keybar-preview-tray"
                      data-testid="terminal-keybar-preview-tray"
                    >
                      {draftIds.map((id, index) => {
                        const resolved = resolveMobileToolbarItem(id, prefs.keybindings)
                        const humanLabel = getToolbarItemLocalizedLabel(id, resolved, t)
                        const isSelected = selectedKeybarId === id
                        const isPanelToggle = Boolean(resolved?.specialAction)
                        const isIconCap =
                          Boolean(resolved?.specialAction) ||
                          (resolved?.displayMode === 'icon' && resolved.icon !== undefined)
                        return (
                          <button
                            key={id}
                            type="button"
                            draggable
                            aria-pressed={isSelected}
                            aria-label={humanLabel}
                            title={humanLabel}
                            data-keybar-preview-index={index}
                            data-testid={`terminal-keybar-preview-item-${id}`}
                            className={`term-keybar-preview-cap${isPanelToggle ? ' term-keybar-preview-cap--panel' : ''}${isSelected ? ' term-keybar-preview-cap--selected' : ''}${keybarDragOverIdx === index ? ' term-toolbar-mgr-drag--over' : ''}`}
                            onDragStart={(e) => handleKeybarDragStart(index, e)}
                            onDragOver={(e) => handleKeybarDragOver(index, e)}
                            onDrop={(e) => handleKeybarDrop(index, e)}
                            onDragEnd={() => {
                              setKeybarDragIdx(null)
                              setKeybarDragOverIdx(null)
                            }}
                            onPointerDown={(e) => handleKeybarCapPointerDown(index, e)}
                            onPointerMove={handleKeybarCapPointerMove}
                            onPointerUp={handleKeybarCapPointerEnd}
                            onPointerCancel={handleKeybarCapPointerEnd}
                            onClick={() => setSelectedKeybarId((prev) => (prev === id ? null : id))}
                          >
                            {isIconCap && resolved?.icon ? (
                              <HelmxIcon name={resolved.icon} size={14} />
                            ) : (
                              <span>{resolved?.label ?? humanLabel}</span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {selectedKeybarIdx >= 0 && selectedKeybarId !== null ? (
                    <div
                      className="term-kb-step-bar"
                      data-testid="terminal-keybar-selected-bar"
                    >
                      <span className="term-kb-step-bar-label">
                        {t(TERMINAL_INPUT_COPY.toolbarSelectedLabel)}{' '}
                        <strong>
                          {getToolbarItemLocalizedLabel(
                            selectedKeybarId,
                            selectedKeybarResolved,
                            t,
                          )}
                        </strong>
                      </span>
                      <div className="term-kb-inline-row term-kb-step-bar-actions">
                        <IconButton
                          variant="secondary"
                          size="xs"
                          icon="arrow-left"
                          label={t(TERMINAL_INPUT_COPY.kbMoveLeft)}
                          disabled={selectedKeybarIdx === 0}
                          onClick={() => moveKeybarItem(selectedKeybarIdx, -1)}
                        />
                        <IconButton
                          variant="secondary"
                          size="xs"
                          icon="arrow-right"
                          label={t(TERMINAL_INPUT_COPY.kbMoveRight)}
                          disabled={selectedKeybarIdx === draftIds.length - 1}
                          onClick={() => moveKeybarItem(selectedKeybarIdx, 1)}
                        />
                        <Button
                          variant="ghost"
                          size="xs"
                          icon="x"
                          onClick={() => toggleKeybarItem(selectedKeybarId)}
                        >
                          {t(TERMINAL_INPUT_COPY.toolbarRemove)}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </Stack>
              </Card>

              {/* Panels & Modifiers Pool */}
              <Card variant="subtle">
                <Stack gap="sm">
                  <strong>{t(TERMINAL_INPUT_COPY.toolbarToolModGroup)}</strong>
                  <div className="term-toolbar-mgr-chips">
                    {toolAndModItems.map((item) => {
                      const active = activeKeybarSet.has(item.id)
                      const resolved = resolveMobileToolbarItem(item.id, prefs.keybindings)
                      const humanLabel = getToolbarItemLocalizedLabel(item.id, resolved, t)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-pressed={active}
                          className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                          onClick={() => toggleKeybarItem(item.id)}
                        >
                          <HelmxIcon name={active ? 'check' : (item.icon ?? 'plus')} size={12} />
                          <span>{humanLabel}</span>
                        </button>
                      )
                    })}
                  </div>
                </Stack>
              </Card>

              {/* Terminal Keys & Symbols Pool */}
              <Card variant="subtle">
                <Stack gap="sm">
                  <strong>{t(TERMINAL_INPUT_COPY.toolbarBuiltinGroup)}</strong>
                  <div className="term-toolbar-mgr-chips">
                    {terminalKeyItems.map((item) => {
                      const active = activeKeybarSet.has(item.id)
                      const resolved = resolveMobileToolbarItem(item.id, prefs.keybindings)
                      const humanLabel = getToolbarItemLocalizedLabel(item.id, resolved, t)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-pressed={active}
                          title={humanLabel}
                          className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                          onClick={() => toggleKeybarItem(item.id)}
                        >
                          <HelmxIcon name={active ? 'check' : 'plus'} size={12} />
                          <span>{item.label}</span>
                        </button>
                      )
                    })}
                  </div>
                </Stack>
              </Card>

              {/* Custom Macros Pool */}
              <Card variant="subtle">
                <Stack gap="sm">
                  <div className="term-kb-inline-row">
                    <strong>{t(TERMINAL_INPUT_COPY.toolbarMacroGroup)}</strong>
                    <div className="term-kb-drawer-spacer" />
                    <Button
                      variant="inline"
                      size="xs"
                      icon="plus"
                      data-testid="terminal-toolbar-new-macro-btn"
                      onClick={() => openCreateEditor({ pinMobile: true })}
                    >
                      {t(TERMINAL_INPUT_COPY.kbNewButton)}
                    </Button>
                  </div>
                  {prefs.keybindings.length === 0 ? (
                    <span className="text-muted">{t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}</span>
                  ) : (
                    <div className="term-toolbar-mgr-chips">
                      {prefs.keybindings.map((kb) => {
                        const toolbarId = `kb:${kb.id}`
                        const active = activeKeybarSet.has(toolbarId)
                        return (
                          <button
                            key={toolbarId}
                            type="button"
                            aria-pressed={active}
                            title={kb.label}
                            className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                            onClick={() => toggleKeybarItem(toolbarId)}
                          >
                            <HelmxIcon name={active ? 'check' : 'plus'} size={12} />
                            <span>{kb.label}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </Stack>
              </Card>
            </Stack>
          )}
        </Stack>
      </div>
    </DetailDrawer>
  )
}

// Thin tab-preset aliases so existing call sites & tests keep clean ergonomics.
export interface KeybindingManagerDrawerProps {
  open: boolean
  inline?: boolean
  onClose: () => void
  preferencesOverride?: TerminalPreferencesDoc
  presets?: readonly TerminalPreset[]
  initialMode?: 'list' | 'create'
}

export function KeybindingManagerDrawer(props: KeybindingManagerDrawerProps): ReactNode {
  return <TerminalShortcutsDrawer {...props} initialTab="macros" />
}

export interface MobileToolbarManagerDrawerProps {
  open: boolean
  inline?: boolean
  onClose: () => void
  preferencesOverride?: TerminalPreferencesDoc
  presets?: readonly TerminalPreset[]
  onOpenKeybindingManager?: () => void
}

export function MobileToolbarManagerDrawer(props: MobileToolbarManagerDrawerProps): ReactNode {
  return (
    <TerminalShortcutsDrawer
      open={props.open}
      inline={props.inline}
      onClose={props.onClose}
      preferencesOverride={props.preferencesOverride}
      presets={props.presets}
      initialTab="keybar"
    />
  )
}
