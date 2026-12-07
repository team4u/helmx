/**
 * Right-side `<DetailDrawer>` managers and pinnable `@helmx/ui` `<Popover>` for `builtin:terminal`:
 * - `DesktopShortcutPopover`: `@helmx/ui` `<Popover>` triggered by `icon="zap"` in the 46px desktop
 *   topbar, with `<PopoverHeader>` (pin toggle, Manage Shortcuts, optional Mobile Toolbar link),
 *   `<SearchBox surface="subtle" size="sm">` filter, and `<PopoverItem>` macro rows (`<Kbd>` preview
 *   + running spinner/cancel); pinning opens a calm non-modal floating Quiet Surface panel persisted
 *   via `usePersistedState`.
 * - `KeybindingManagerDrawer`: Right-side `<DetailDrawer>` (`initialFocus="first-field"` on create/edit)
 *   for browsing, searching, reordering, creating, editing (label, icon, `showInDesktop`, multi-step
 *   text/key/delay/raw sequence with chord recorder & virtual key picker), deleting (`<ConfirmDialog danger>`),
 *   and resetting defaults — persists via `preferences_save`.
 * - `MobileToolbarManagerDrawer`: Right-side `<DetailDrawer>` managing `mobileToolbarIds` with
 *   drag-and-drop + Up/Down reordering, toggleable tools/modifiers/keys/macros, reset defaults,
 *   and `preferences_save`.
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
  formatShortcutDisplay,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverPortal,
  PopoverTrigger,
  SearchBox,
  SegmentedControl,
  Stack,
  Switch,
  useListKeyboardNav,
  usePersistedState,
  type HelmxIconName,
} from '@helmx/ui'
import { usePluginContext, usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import { formatErrorMessage, type TerminalPreset } from './types.ts'
import {
  BUILTIN_MOBILE_TOOLBAR_ITEMS,
  DEFAULT_AGENT_KEYBINDINGS,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  KEYBINDING_QUICK_TEMPLATES,
  MAX_KEYBINDING_STEPS,
  SHORTCUT_ICON_OPTIONS,
  TERMINAL_INPUT_COPY,
  TERMINAL_PREFERENCES_DOC,
  clampDelayMs,
  createKeybindingRunner,
  extractKeybindingSendBoxText,
  formatKeybindingStep,
  formatKeybindingStepsSummary,
  isCompactShortcutKbd,
  isShortcutSummaryRedundant,
  keyboardEventToKeyStep,
  parseDesktopShortcutPinned,
  parsePreferencesDoc,
  partitionKeybindingsByPreset,
  resolveMobileToolbarItem,
  type KeybindingQuickTemplate,
  type KeybindingRunner,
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

type PickerTabId = 'nav' | 'fn' | 'mod' | 'advanced'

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

// ---------------------------------------------------------------------------
// DesktopShortcutPopover (keyboard-navigable macro palette) & DesktopMacroStrip
// ---------------------------------------------------------------------------

export interface DesktopShortcutPopoverProps {
  disabled?: boolean
  className?: string
  /** Optional controlled open state (e.g. triggered via Cmd/Ctrl+Shift+M). */
  open?: boolean
  onOpenChange?: (next: boolean) => void
  /** Active terminal preset ID used to prioritize preset-scoped macros. */
  activePresetId?: string
  onSendSequence: (sequence: string) => void
  /** Inserts text into SendBox when a macro targets `'sendbox'`. */
  onInsertToSendBox?: (text: string) => void
  onOpenManager?: () => void
  /** Deprecated optional prop kept for backwards compatibility; no longer rendered in desktop popover. */
  onOpenToolbarManager?: () => void
  /** Called when closing the popover so focus returns cleanly to xterm. */
  onReturnFocus?: () => void
  preferencesOverride?: TerminalPreferencesDoc
  /** Controlled pinned state for the non-occluding horizontal `DesktopMacroStrip`. */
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
                    icon="settings"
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

/**
 * Calm, single-row `32px` horizontal pinned macro bar participating cleanly in the
 * terminal viewport flex layout (zero horizontal col compression, zero canvas occlusion,
 * zero collision with the top-right search pill).
 */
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
            icon="settings"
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
// KeybindingManagerDrawer (Right-Side <DetailDrawer>)
// ---------------------------------------------------------------------------

export interface KeybindingManagerDrawerProps {
  open: boolean
  inline?: boolean
  onClose: () => void
  preferencesOverride?: TerminalPreferencesDoc
  /** Available terminal presets for optional preset affinity scoping. */
  presets?: readonly TerminalPreset[]
  /** Optional initial view mode when opening (`list` default, or `create`). */
  initialMode?: 'list' | 'create'
}

export function KeybindingManagerDrawer({
  open,
  inline,
  onClose,
  preferencesOverride,
  presets,
  initialMode = 'list',
}: KeybindingManagerDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const rawPrefs = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  const prefs = useMemo(
    () => preferencesOverride ?? parsePreferencesDoc(rawPrefs),
    [preferencesOverride, rawPrefs],
  )

  const [listSearch, setListSearch] = useState('')
  const [editing, setEditing] = useState<'create' | TerminalKeybinding | null>(null)
  const [label, setLabel] = useState('')
  const [icon, setIcon] = useState<HelmxIconName>('zap')
  const [showInDesktop, setShowInDesktop] = useState(true)
  const [target, setTarget] = useState<TerminalKeybindingTarget>('terminal')
  const [presetIds, setPresetIds] = useState<string[]>([])
  const [steps, setSteps] = useState<TerminalKeybindingStep[]>([])
  const [selectedStepIdx, setSelectedStepIdx] = useState<number | null>(null)
  const [recording, setRecording] = useState(false)
  const [pickerTab, setPickerTab] = useState<PickerTabId>('nav')
  const [modPrefix, setModPrefix] = useState<'C-' | 'M-'>('C-')
  const [textDraft, setTextDraft] = useState('')
  const [delayDraft, setDelayDraft] = useState('40')
  const [rawDraft, setRawDraft] = useState('')

  const [saving, setSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<TerminalKeybinding | null>(null)
  const [confirmResetOpen, setConfirmResetOpen] = useState(false)

  const openCreateEditor = useCallback((): void => {
    setEditing('create')
    setLabel('')
    setIcon('zap')
    setShowInDesktop(true)
    setTarget('terminal')
    setPresetIds([])
    setSteps([])
    setSelectedStepIdx(null)
    setRecording(false)
    setPickerTab('nav')
    setTextDraft('')
    setDelayDraft('40')
    setRawDraft('')
    setErrorMessage(null)
  }, [])

  const openEditEditor = useCallback((binding: TerminalKeybinding): void => {
    setEditing(binding)
    setLabel(binding.label)
    setIcon(resolveShortcutIcon(binding.icon))
    setShowInDesktop(binding.showInDesktop !== false)
    setTarget(binding.target ?? 'terminal')
    setPresetIds(binding.presetIds ? [...binding.presetIds] : [])
    setSteps(binding.steps.map((s) => ({ ...s })))
    setSelectedStepIdx(null)
    setRecording(false)
    setPickerTab('nav')
    setTextDraft('')
    setDelayDraft('40')
    setRawDraft('')
    setErrorMessage(null)
  }, [])

  const prevOpenRef = useRef(false)
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!open) {
      setRecording(false)
      setConfirmResetOpen(false)
      return
    }
    if (justOpened) {
      setListSearch('')
      setErrorMessage(null)
      setDeleteTarget(null)
      setConfirmResetOpen(false)
      setRecording(false)
      if (initialMode === 'create') {
        openCreateEditor()
      } else {
        setEditing(null)
      }
    }
  }, [open, initialMode, openCreateEditor])

  const appendSteps = useCallback((nextItems: readonly TerminalKeybindingStep[]): void => {
    if (nextItems.length === 0) return
    setSteps((prev) => {
      if (prev.length >= MAX_KEYBINDING_STEPS) return prev
      const remaining = MAX_KEYBINDING_STEPS - prev.length
      return [...prev, ...nextItems.slice(0, remaining)]
    })
  }, [])

  // Window-level capture listener while chord recorder is active.
  useEffect(() => {
    if (!open || !editing || !recording || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isEditableTarget(document.activeElement)) return
      const step = keyboardEventToKeyStep(event)
      if (!step) return
      event.preventDefault()
      event.stopPropagation()
      appendSteps([step])
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, editing, recording, appendSteps])

  const persistKeybindings = async (nextList: TerminalKeybinding[]): Promise<boolean> => {
    setSaving(true)
    setErrorMessage(null)
    try {
      await ctx.callAction('preferences_save', { keybindings: nextList })
      return true
    } catch (err) {
      setErrorMessage(formatErrorMessage(err))
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleSaveEditor = async (): Promise<void> => {
    const trimmedLabel = label.trim()
    if (trimmedLabel === '' || steps.length === 0 || saving) return
    const nextItem: TerminalKeybinding = {
      id: editing === 'create' || editing === null ? `custom-${Date.now()}` : editing.id,
      label: trimmedLabel.slice(0, 48),
      icon,
      steps: steps.map((s) => ({ ...s })),
      showInDesktop,
      ...(presetIds.length > 0 ? { presetIds } : {}),
      ...(target === 'sendbox' ? { target: 'sendbox' } : {}),
      ...(editing !== 'create' && editing?.builtin ? { builtin: true } : {}),
    }

    const exists = prefs.keybindings.some((item) => item.id === nextItem.id)
    const nextList = exists
      ? prefs.keybindings.map((item) => (item.id === nextItem.id ? nextItem : item))
      : [...prefs.keybindings, nextItem]

    const ok = await persistKeybindings(nextList)
    if (ok) {
      setRecording(false)
      setEditing(null)
    }
  }

  const handleMoveBinding = async (index: number, delta: -1 | 1): Promise<void> => {
    const target = index + delta
    if (target < 0 || target >= prefs.keybindings.length || saving) return
    const nextList = moveArrayItem(prefs.keybindings, index, target)
    await persistKeybindings(nextList)
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget || saving) return
    const targetId = deleteTarget.id
    const nextList = prefs.keybindings.filter((item) => item.id !== targetId)
    const ok = await persistKeybindings(nextList)
    if (ok) {
      setDeleteTarget(null)
      if (editing !== 'create' && editing?.id === targetId) {
        setEditing(null)
      }
    }
  }

  const handleConfirmResetDefaults = async (): Promise<void> => {
    if (saving) return
    const defaults = DEFAULT_AGENT_KEYBINDINGS.map((kb) => ({
      ...kb,
      steps: kb.steps.map((s) => ({ ...s })),
    }))
    const ok = await persistKeybindings(defaults)
    if (ok) {
      setConfirmResetOpen(false)
    }
  }

  const applyTemplate = (tpl: KeybindingQuickTemplate): void => {
    setLabel(tpl.label)
    setIcon(tpl.icon)
    setSteps(tpl.steps.map((s) => ({ ...s })))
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

  const filteredList = useMemo(
    () =>
      prefs.keybindings
        .map((kb, originalIndex) => ({ kb, originalIndex }))
        .filter(({ kb }) => matchesShortcutQuery(kb, listSearch)),
    [prefs.keybindings, listSearch],
  )

  const isEditing = editing !== null
  const isEditingExisting = editing !== null && editing !== 'create'
  const canSave = !saving && label.trim() !== '' && steps.length > 0

  const handleEditorKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (isEditing && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSave) {
      e.preventDefault()
      void handleSaveEditor()
    }
  }

  const drawerTitle = !isEditing
    ? t(TERMINAL_INPUT_COPY.kbManagerTitle)
    : isEditingExisting
      ? editing.label
      : t(TERMINAL_INPUT_COPY.kbNewTitle)

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      title={drawerTitle}
      initialFocus={isEditing ? 'first-field' : 'container'}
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
              disabled={!canSave}
              onClick={() => void handleSaveEditor()}
            >
              {t(TERMINAL_INPUT_COPY.save)}
            </Button>
          </div>
        ) : (
          <div className="term-kb-drawer-footer">
            <Button
              variant="secondary"
              size="sm"
              icon="rotate-ccw"
              disabled={saving}
              data-testid="terminal-kb-reset-defaults"
              onClick={() => setConfirmResetOpen(true)}
            >
              {t(TERMINAL_INPUT_COPY.kbResetDefaults)}
            </Button>
            <div className="term-kb-drawer-spacer" />
            <Button
              variant="primary"
              size="sm"
              icon="plus"
              disabled={saving}
              onClick={openCreateEditor}
            >
              {t(TERMINAL_INPUT_COPY.kbNewButton)}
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
            open={confirmResetOpen}
            onOpenChange={setConfirmResetOpen}
            inline={inline}
            danger
            pending={saving}
            title={t(TERMINAL_INPUT_COPY.kbResetConfirmTitle)}
            description={t(TERMINAL_INPUT_COPY.kbResetConfirmDesc)}
            confirmText={t(TERMINAL_INPUT_COPY.kbResetDefaults)}
            cancelText={t(TERMINAL_INPUT_COPY.cancel)}
            onConfirm={() => void handleConfirmResetDefaults()}
          />
        </>
      }
    >
      <div
        data-testid="terminal-keybinding-manager-drawer"
        onKeyDown={handleEditorKeyDown}
      >
        <Stack gap="md">
          {errorMessage ? <Callout tone="err">{errorMessage}</Callout> : null}

          {!isEditing ? (
            prefs.keybindings.length === 0 ? (
              <EmptyState
                compact
                icon="zap"
                title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
                action={
                  <Button variant="primary" size="sm" icon="plus" onClick={openCreateEditor}>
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
                  <List label={t(TERMINAL_INPUT_COPY.kbManagerTitle)}>
                    {filteredList.map(({ kb, originalIndex }) => {
                      const summary = formatKeybindingStepsSummary(kb.steps)
                      const redundant = isShortcutSummaryRedundant(kb.label, summary)
                      const compactKbd = !redundant && isCompactShortcutKbd(kb.steps, summary)
                      return (
                        <ListRow
                          key={kb.id}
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
                            kb.showInDesktop === false ? (
                              <Badge tone="neutral">Mobile</Badge>
                            ) : undefined
                          }
                          onSelect={() => openEditEditor(kb)}
                          actions={
                            <>
                              <IconButton
                                variant="ghost"
                                size="xs"
                                icon="arrow-up"
                                label={t(TERMINAL_INPUT_COPY.kbMoveUp)}
                                disabled={
                                  listSearch.trim() !== '' || originalIndex === 0 || saving
                                }
                                onClick={() => void handleMoveBinding(originalIndex, -1)}
                              />
                              <IconButton
                                variant="ghost"
                                size="xs"
                                icon="arrow-down"
                                label={t(TERMINAL_INPUT_COPY.kbMoveDown)}
                                disabled={
                                  listSearch.trim() !== '' ||
                                  originalIndex === prefs.keybindings.length - 1 ||
                                  saving
                                }
                                onClick={() => void handleMoveBinding(originalIndex, 1)}
                              />
                              <IconButton
                                variant="ghost"
                                size="xs"
                                icon="edit"
                                label={t(TERMINAL_INPUT_COPY.kbEdit)}
                                disabled={saving}
                                onClick={() => openEditEditor(kb)}
                              />
                              <IconButton
                                variant="ghost"
                                size="xs"
                                icon="trash-2"
                                label={t(TERMINAL_INPUT_COPY.kbDelete)}
                                disabled={saving}
                                onClick={() => setDeleteTarget(kb)}
                              />
                            </>
                          }
                        />
                      )
                    })}
                  </List>
                )}
              </Stack>
            )
          ) : (
            <Stack gap="md">
              {/* Quick templates */}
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

              {/* Label, Icon & Desktop visibility */}
              <Field label={t(TERMINAL_INPUT_COPY.kbLabelField)} required>
                <Input
                  size="md"
                  value={label}
                  placeholder={t(TERMINAL_INPUT_COPY.kbLabelPlaceholder)}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </Field>

              <Field label={t(TERMINAL_INPUT_COPY.kbIconField)} htmlFor={false}>
                <div className="term-kb-icon-picker" role="radiogroup" aria-label={t(TERMINAL_INPUT_COPY.kbIconField)}>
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

              <Field label={t(TERMINAL_INPUT_COPY.kbShowInDesktop)} htmlFor={false}>
                <Switch
                  checked={showInDesktop}
                  onChange={setShowInDesktop}
                  aria-label={t(TERMINAL_INPUT_COPY.kbShowInDesktop)}
                />
              </Field>

              <Field label={t(TERMINAL_INPUT_COPY.kbTargetField)} htmlFor={false}>
                <SegmentedControl<TerminalKeybindingTarget>
                  size="sm"
                  value={target}
                  onValueChange={setTarget}
                  items={[
                    { value: 'terminal', label: t(TERMINAL_INPUT_COPY.kbTargetTerminal) },
                    { value: 'sendbox', label: t(TERMINAL_INPUT_COPY.kbTargetSendBox) },
                  ]}
                />
              </Field>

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

              {/* Action sequence timeline */}
              <Card variant="subtle">
                <Stack gap="sm">
                  <div className="term-kb-inline-row">
                    <span>
                      {t(TERMINAL_INPUT_COPY.kbStepsTitle)} ({steps.length}/{MAX_KEYBINDING_STEPS})
                    </span>
                    <div className="term-kb-drawer-spacer" />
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
                        return (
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
                        )
                      })()
                    : null}
                </Stack>
              </Card>

              {/* Virtual key picker & step builders */}
              <Card variant="subtle">
                <Stack gap="sm">
                  <SegmentedControl<PickerTabId>
                    size="sm"
                    value={pickerTab}
                    onValueChange={setPickerTab}
                    items={[
                      { value: 'nav', label: t(TERMINAL_INPUT_COPY.kbTabNav) },
                      { value: 'fn', label: t(TERMINAL_INPUT_COPY.kbTabFn) },
                      { value: 'mod', label: t(TERMINAL_INPUT_COPY.kbTabMod) },
                      { value: 'advanced', label: t(TERMINAL_INPUT_COPY.kbTabAdvanced) },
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
                    </Stack>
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

// ---------------------------------------------------------------------------
// MobileToolbarManagerDrawer (Right-Side <DetailDrawer>)
// ---------------------------------------------------------------------------

export interface MobileToolbarManagerDrawerProps {
  open: boolean
  inline?: boolean
  onClose: () => void
  preferencesOverride?: TerminalPreferencesDoc
  onOpenKeybindingManager?: () => void
}

export function MobileToolbarManagerDrawer({
  open,
  inline,
  onClose,
  preferencesOverride,
  onOpenKeybindingManager,
}: MobileToolbarManagerDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const rawPrefs = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  const prefs = useMemo(
    () => preferencesOverride ?? parsePreferencesDoc(rawPrefs),
    [preferencesOverride, rawPrefs],
  )

  const [draftIds, setDraftIds] = useState<string[]>([])
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const activeListRef = useRef<HTMLDivElement | null>(null)
  const pointerDragIdxRef = useRef<number | null>(null)
  const pointerDragOverRef = useRef<number | null>(null)

  const prevOpenRef = useRef(false)
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!justOpened) return
    setDraftIds([...prefs.mobileToolbarIds])
    setDragIndex(null)
    setDragOverIndex(null)
    setErrorMessage(null)
  }, [open, prefs.mobileToolbarIds])

  const activeSet = useMemo(() => new Set(draftIds), [draftIds])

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

  const toggleItem = (id: string): void => {
    setDraftIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  const moveItem = (index: number, delta: -1 | 1): void => {
    const nextIdx = index + delta
    if (nextIdx < 0 || nextIdx >= draftIds.length) return
    setDraftIds((prev) => moveArrayItem(prev, index, nextIdx))
  }

  const handleDragStart = (index: number, e: DragEvent<HTMLDivElement>): void => {
    setDragIndex(index)
    try {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', String(index))
    } catch {
      // Ignore synthetic drag events without dataTransfer.
    }
  }

  const handleDragOver = (index: number, e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    if (dragOverIndex !== index) setDragOverIndex(index)
  }

  const handleDrop = (targetIndex: number, e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    if (dragIndex !== null && dragIndex !== targetIndex) {
      setDraftIds((prev) => moveArrayItem(prev, dragIndex, targetIndex))
    }
    setDragIndex(null)
    setDragOverIndex(null)
  }

  // Pointer-based touch drag-reorder for iOS Safari / Android Chrome where HTML5 drag is unsupported.
  const handleTouchHandlePointerDown = (
    index: number,
    e: ReactPointerEvent<HTMLButtonElement>,
  ): void => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    e.preventDefault()
    pointerDragIdxRef.current = index
    pointerDragOverRef.current = index
    setDragIndex(index)
    setDragOverIndex(index)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Ignore synthetic events without pointer capture support.
    }
  }

  const handleTouchHandlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const startIdx = pointerDragIdxRef.current
    if (startIdx === null) return
    const listEl = activeListRef.current
    if (!listEl) return
    const rows = listEl.querySelectorAll<HTMLElement>('[data-toolbar-row-index]')
    let targetIdx = startIdx
    for (const row of rows) {
      const rect = row.getBoundingClientRect()
      if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
        const parsed = Number(row.getAttribute('data-toolbar-row-index'))
        if (Number.isInteger(parsed)) {
          targetIdx = parsed
          break
        }
      }
    }
    if (pointerDragOverRef.current !== targetIdx) {
      pointerDragOverRef.current = targetIdx
      setDragOverIndex(targetIdx)
    }
  }

  const handleTouchHandlePointerEnd = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const fromIdx = pointerDragIdxRef.current
    const toIdx = pointerDragOverRef.current
    pointerDragIdxRef.current = null
    pointerDragOverRef.current = null
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      // Ignore release errors.
    }
    if (fromIdx !== null && toIdx !== null && fromIdx !== toIdx) {
      setDraftIds((prev) => moveArrayItem(prev, fromIdx, toIdx))
    }
    setDragIndex(null)
    setDragOverIndex(null)
  }

  const handleSave = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    setErrorMessage(null)
    try {
      await ctx.callAction('preferences_save', { mobileToolbarIds: draftIds })
      onClose()
    } catch (err) {
      setErrorMessage(formatErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      title={t(TERMINAL_INPUT_COPY.toolbarManagerTitle)}
      footer={
        <div className="term-kb-drawer-footer">
          <Button
            variant="secondary"
            size="sm"
            icon="rotate-ccw"
            disabled={saving}
            onClick={() => setDraftIds([...DEFAULT_MOBILE_TOOLBAR_IDS])}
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
            onClick={() => void handleSave()}
          >
            {t(TERMINAL_INPUT_COPY.save)}
          </Button>
        </div>
      }
    >
      <div data-testid="terminal-toolbar-manager-drawer">
        <Stack gap="md">
          {errorMessage ? <Callout tone="err">{errorMessage}</Callout> : null}

          {/* Active toolbar items (drag + Up/Down reorderable) */}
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
                <div ref={activeListRef}>
                  <List density="compact" label={t(TERMINAL_INPUT_COPY.toolbarActiveSection)}>
                    {draftIds.map((id, index) => {
                      const resolved = resolveMobileToolbarItem(id, prefs.keybindings)
                      const displayLabel = resolved?.label ?? id
                      const meta =
                        resolved?.kind === 'keybinding' && resolved.keybinding
                          ? formatKeybindingStepsSummary(resolved.keybinding.steps)
                          : id
                      const metaRedundant = isShortcutSummaryRedundant(displayLabel, meta)
                      return (
                        <div
                          key={id}
                          draggable
                          data-toolbar-row-index={index}
                          onDragStart={(e) => handleDragStart(index, e)}
                          onDragOver={(e) => handleDragOver(index, e)}
                          onDrop={(e) => handleDrop(index, e)}
                          onDragEnd={() => {
                            setDragIndex(null)
                            setDragOverIndex(null)
                          }}
                          className={`term-toolbar-mgr-drag${dragOverIndex === index ? ' term-toolbar-mgr-drag--over' : ''}`}
                        >
                          <ListRow
                            interactive={false}
                            leading={
                              <div className="term-kb-inline-row">
                                <button
                                  type="button"
                                  className="term-toolbar-drag-handle"
                                  aria-label={t(TERMINAL_INPUT_COPY.toolbarActiveHint)}
                                  onPointerDown={(e) => handleTouchHandlePointerDown(index, e)}
                                  onPointerMove={handleTouchHandlePointerMove}
                                  onPointerUp={handleTouchHandlePointerEnd}
                                  onPointerCancel={handleTouchHandlePointerEnd}
                                >
                                  <HelmxIcon name="grip-vertical" size={13} />
                                </button>
                                <HelmxIcon
                                  name={
                                    resolved?.icon ??
                                    (resolved?.kind === 'keybinding' ? 'zap' : 'terminal')
                                  }
                                  size={14}
                                />
                              </div>
                            }
                            title={displayLabel}
                            meta={
                              !metaRedundant ? (
                                <span className="term-kb-summary mono" title={meta}>
                                  {meta}
                                </span>
                              ) : undefined
                            }
                            trailing={
                              <div className="term-kb-inline-row">
                                <IconButton
                                  variant="ghost"
                                  size="xs"
                                  icon="arrow-up"
                                  label={t(TERMINAL_INPUT_COPY.kbMoveUp)}
                                  disabled={index === 0}
                                  onClick={() => moveItem(index, -1)}
                                />
                                <IconButton
                                  variant="ghost"
                                  size="xs"
                                  icon="arrow-down"
                                  label={t(TERMINAL_INPUT_COPY.kbMoveDown)}
                                  disabled={index === draftIds.length - 1}
                                  onClick={() => moveItem(index, 1)}
                                />
                                <IconButton
                                  variant="ghost"
                                  size="xs"
                                  icon="x"
                                  label={t(TERMINAL_INPUT_COPY.toolbarRemove)}
                                  onClick={() => toggleItem(id)}
                                />
                              </div>
                            }
                          />
                        </div>
                      )
                    })}
                  </List>
                </div>
              )}
            </Stack>
          </Card>

          {/* Special tools & 3-state modifiers pool */}
          <Card variant="subtle">
            <Stack gap="sm">
              <strong>{t(TERMINAL_INPUT_COPY.toolbarToolModGroup)}</strong>
              <div className="term-toolbar-mgr-chips">
                {toolAndModItems.map((item) => {
                  const active = activeSet.has(item.id)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                      onClick={() => toggleItem(item.id)}
                    >
                      <HelmxIcon name={active ? 'check' : (item.icon ?? 'plus')} size={12} />
                      <span>{item.label}</span>
                    </button>
                  )
                })}
              </div>
            </Stack>
          </Card>

          {/* Terminal keys pool */}
          <Card variant="subtle">
            <Stack gap="sm">
              <strong>{t(TERMINAL_INPUT_COPY.toolbarBuiltinGroup)}</strong>
              <div className="term-toolbar-mgr-chips">
                {terminalKeyItems.map((item) => {
                  const active = activeSet.has(item.id)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                      onClick={() => toggleItem(item.id)}
                    >
                      <HelmxIcon name={active ? 'check' : 'plus'} size={12} />
                      <span>{item.label}</span>
                    </button>
                  )
                })}
              </div>
            </Stack>
          </Card>

          {/* Custom macro pool */}
          <Card variant="subtle">
            <Stack gap="sm">
              <div className="term-kb-inline-row">
                <strong>{t(TERMINAL_INPUT_COPY.toolbarMacroGroup)}</strong>
                <div className="term-kb-drawer-spacer" />
                {onOpenKeybindingManager ? (
                  <Button
                    variant="inline"
                    size="xs"
                    icon="settings"
                    onClick={onOpenKeybindingManager}
                  >
                    {t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
                  </Button>
                ) : null}
              </div>
              {prefs.keybindings.length === 0 ? (
                <span className="text-muted">{t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}</span>
              ) : (
                <div className="term-toolbar-mgr-chips">
                  {prefs.keybindings.map((kb) => {
                    const toolbarId = `kb:${kb.id}`
                    const active = activeSet.has(toolbarId)
                    return (
                      <button
                        key={toolbarId}
                        type="button"
                        aria-pressed={active}
                        title={kb.label}
                        className={`term-toolbar-mgr-chip${active ? ' term-toolbar-mgr-chip--active' : ''}`}
                        onClick={() => toggleItem(toolbarId)}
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
      </div>
    </DetailDrawer>
  )
}
