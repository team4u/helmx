/**
 * Unified Shortcuts & Mobile Keybar Manager (`TerminalShortcutsDialog`),
 * Desktop Shortcut Popover (`DesktopShortcutPopover`), and pinned `DesktopMacroStrip`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { TERMINAL_SHORTCUTS } from '../shortcuts.js'
import './terminal-input.css'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import {
  Button, Callout, ConfirmDialog, ModalDialog, EmptyState, IconButton, Popover, PopoverContent,
  PopoverHeader, PopoverPortal, PopoverTrigger, SearchBox, Stack, TabCount, Tabs, TabsList, TabsTrigger,
  formatShortcutDisplay, isImeComposingEvent, useListKeyboardNav, usePersistedState, useScreenTabHost, type HelmxIconName,
} from '@helmx/ui'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { formatErrorMessage, type TerminalPreset } from './types.ts'
import {
  cloneDefaultKeybindings, DEFAULT_MOBILE_TOOLBAR_IDS, MAX_KEYBINDING_STEPS, TERMINAL_INPUT_COPY,
  buildMacroStepsFromChord, buildMacroStepsFromCommand, clampDelayMs, collectConfiguredProcessScopes,
  createKeybindingRunner, extractKeybindingSendBoxText, formatKeybindingStepsSummary, inferMacroEditorDraft,
  keyboardEventToKeyStep, normalizeProcessScope, parseDesktopShortcutPinned, partitionKeybindingsByProcess,
  resolveShortcutIcon, suggestMacroLabel,
  type KeybindingQuickTemplate, type KeybindingRunner, type MacroChordDraft, type MacroCommandDraft,
  type MacroEditorMode, type TerminalKeybinding, type TerminalKeybindingStep, type TerminalKeybindingTarget,
  type TerminalPreferencesDoc,
} from './keybindings.ts'
import { useTerminalPreferences } from './live-docs.ts'
import { isTerminalElementVisible } from './parse-helpers.ts'
import { moveArrayItem } from './shortcut-reorder.ts'
import { KeybindingChipList, ProcessScopeChips, type KeybindingChipSection } from './shortcut-shared.tsx'
import { MacroEditorForm, MacroListView, MobileKeybarEditor } from './ShortcutEditorList.tsx'

export type TerminalShortcutsDialogTab = 'macros' | 'keybar'

const preventMouse = (e: MouseEvent): void => e.preventDefault()
const isEditableTarget = (el: Element | null): boolean =>
  Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el instanceof HTMLElement && el.isContentEditable)))
const matchesShortcutQuery = (kb: TerminalKeybinding, rawQuery: string): boolean => {
  const q = rawQuery.trim().toLowerCase()
  return q === '' || kb.label.toLowerCase().includes(q) || kb.id.toLowerCase().includes(q) ||
    (kb.processes?.some((p) => p.toLowerCase().includes(q)) ?? false) || formatKeybindingStepsSummary(kb.steps).toLowerCase().includes(q)
}
const sameStringArray = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])
const isCoarsePointerDevice = (): boolean => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try { return window.matchMedia('(pointer: coarse)').matches } catch { return false }
}
const syncToolbarToken = (ids: readonly string[], token: string, want: boolean): string[] | undefined => {
  const has = ids.includes(token)
  return want && !has ? [...ids, token] : !want && has ? ids.filter((id) => id !== token) : undefined
}

function useKeybindingRunnerState(
  onSendSequence: (seq: string) => void, disabled: boolean, onInsertToSendBox?: (text: string) => void,
  hooks?: { onBeforeSendBox?: () => void; onAfterRun?: () => void },
): { runningId: string | null; runBinding: (binding: TerminalKeybinding) => void } {
  const [runningId, setRunningId] = useState<string | null>(null)
  const sendRef = useRef(onSendSequence); sendRef.current = onSendSequence
  const hooksRef = useRef(hooks); hooksRef.current = hooks
  const runnerRef = useRef<KeybindingRunner | null>(null)
  if (!runnerRef.current) runnerRef.current = createKeybindingRunner((seq) => sendRef.current(seq), { onStateChange: setRunningId })
  useEffect(() => () => runnerRef.current?.cancel(), [])
  useEffect(() => { if (disabled) runnerRef.current?.cancel() }, [disabled])
  const runBinding = useCallback((binding: TerminalKeybinding): void => {
    if (disabled) return
    if (binding.target === 'sendbox' && onInsertToSendBox) {
      hooksRef.current?.onBeforeSendBox?.(); onInsertToSendBox(extractKeybindingSendBoxText(binding)); return
    }
    const runner = runnerRef.current
    if (!runner) return
    if (runner.activeId() === binding.id) { runner.cancel(); return }
    void runner.run(binding); hooksRef.current?.onAfterRun?.()
  }, [disabled, onInsertToSendBox])
  return { runningId, runBinding }
}

// --- DesktopShortcutPopover & DesktopMacroStrip ---
export interface DesktopShortcutPopoverProps {
  disabled?: boolean; className?: string; open?: boolean; onOpenChange?: (next: boolean) => void
  activePresetId?: string; activeProcess?: string; foregroundCommand?: string
  processOverride?: string | null; onProcessOverrideChange?: (next: string | null) => void
  onSendSequence: (sequence: string) => void; onInsertToSendBox?: (text: string) => void
  onOpenCreate?: () => void; onOpenManager?: () => void; onOpenToolbarManager?: () => void
  onReturnFocus?: () => void; preferencesOverride?: TerminalPreferencesDoc; pinned?: boolean; onPinnedChange?: (next: boolean) => void
}

export function DesktopShortcutPopover(p: DesktopShortcutPopoverProps): ReactNode {
  const { disabled = false, processOverride = null, onOpenChange, onPinnedChange, onReturnFocus, onOpenCreate, onOpenManager } = p
  const t = usePluginTranslator(), prefs = useTerminalPreferences(p.preferencesOverride)
  const [internalOpen, setInternalOpen] = useState(false)
  const popoverOpen = p.open ?? internalOpen
  const setPopoverOpen = useCallback((next: boolean) => (onOpenChange ? onOpenChange(next) : setInternalOpen(next)), [onOpenChange])
  const [persistedPinned, setPersistedPinned] = usePersistedState<boolean>('desktop-shortcut-pinned', false, { tier: 'local', parse: parseDesktopShortcutPinned })
  const [searchQuery, setSearchQuery] = useState('')
  const [showAllProcesses, setShowAllProcesses] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const { runningId, runBinding } = useKeybindingRunnerState(p.onSendSequence, disabled, p.onInsertToSendBox, {
    onBeforeSendBox: () => setPopoverOpen(false), onAfterRun: () => { setPopoverOpen(false); onReturnFocus?.() },
  })
  const pinned = p.pinned ?? persistedPinned
  const setPinned = useCallback((next: boolean) => (onPinnedChange ? onPinnedChange(next) : setPersistedPinned(next)), [onPinnedChange, setPersistedPinned])
  useEffect(() => { if (!popoverOpen) { setSearchQuery(''); setShowAllProcesses(false) } }, [popoverOpen])

  const desktopBindings = useMemo(() => prefs.keybindings.filter((kb) => kb.showInDesktop !== false), [prefs.keybindings])
  const allAvailableProcesses = useMemo(() => collectConfiguredProcessScopes(desktopBindings), [desktopBindings])
  const filteredBindings = useMemo(() => desktopBindings.filter((kb) => matchesShortcutQuery(kb, searchQuery)), [desktopBindings, searchQuery])
  const partitioned = useMemo(
    () => partitionKeybindingsByProcess(filteredBindings, { activePresetId: p.activePresetId, activeProcess: p.activeProcess, foregroundCommand: p.foregroundCommand, processOverride }),
    [filteredBindings, p.activePresetId, p.activeProcess, p.foregroundCommand, processOverride],
  )
  const sections = useMemo<KeybindingChipSection[]>(() => {
    if (showAllProcesses) return [{ key: 'all', items: filteredBindings, offset: 0, showProcessBadges: true, gridTestId: 'terminal-shortcut-popover-grid' }]
    const others = searchQuery.trim() !== '' ? partitioned.others : []
    return [
      { key: 'matched', label: partitioned.context.effectiveProcess ?? t(TERMINAL_INPUT_COPY.kbRecommendedSection), items: partitioned.matched, offset: 0 },
      { key: 'common', label: partitioned.matched.length > 0 || others.length > 0 ? t(TERMINAL_INPUT_COPY.kbCommonSection) : undefined, items: partitioned.common, offset: partitioned.matched.length },
      { key: 'others', label: t(TERMINAL_INPUT_COPY.kbOtherPresetsSection), items: others, offset: partitioned.matched.length + partitioned.common.length, showProcessBadges: true },
    ]
  }, [showAllProcesses, filteredBindings, partitioned, searchQuery, t])

  const flatOrdered = useMemo(() => sections.flatMap((s) => s.items), [sections])
  const listNav = useListKeyboardNav({
    count: flatOrdered.length, initialIndex: 0, enabled: popoverOpen && flatOrdered.length > 0,
    onSelect: (index) => { const picked = flatOrdered[index]; if (picked) runBinding(picked) },
  })
  const autoChipLabel = partitioned.context.detectedProcess ? `${t(TERMINAL_INPUT_COPY.kbProcessAutoChip)} (${partitioned.context.detectedProcess})` : t(TERMINAL_INPUT_COPY.kbProcessAutoChip)

  return (
    <Popover open={popoverOpen} onOpenChange={(next) => { setPopoverOpen(next); if (!next) onReturnFocus?.() }}>
      <PopoverTrigger asChild>
        <IconButton
          variant={popoverOpen || pinned ? 'secondary' : 'ghost'} size="sm" icon="zap" active={popoverOpen || pinned} aria-pressed={popoverOpen || pinned}
          label={t(TERMINAL_INPUT_COPY.desktopShortcuts)} title={`${t(TERMINAL_INPUT_COPY.desktopShortcuts)} (${formatShortcutDisplay(TERMINAL_SHORTCUTS['open-macros'])})`}
          className={p.className} data-testid="terminal-desktop-shortcuts-trigger" onMouseDown={preventMouse}
        />
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          side="bottom" align="end" className="term-shortcut-popover" data-testid="terminal-desktop-shortcut-popover"
          onOpenAutoFocus={(e) => { if (searchInputRef.current) { e.preventDefault(); searchInputRef.current.focus() } }}
        >
          <PopoverHeader
            title={t(TERMINAL_INPUT_COPY.desktopShortcuts)} subtitle={`${flatOrdered.length}`} divider
            trailing={
              <div className="flex-row-sm">
                {onOpenCreate ? <IconButton variant="ghost" size="xs" icon="plus" label={t(TERMINAL_INPUT_COPY.kbNewButton)} data-testid="terminal-desktop-shortcuts-create" onMouseDown={preventMouse} onClick={() => { setPopoverOpen(false); onOpenCreate() }} /> : null}
                <IconButton
                  variant={pinned ? 'secondary' : 'ghost'} size="xs" icon="pin" active={pinned} aria-pressed={pinned}
                  label={t(pinned ? TERMINAL_INPUT_COPY.unpinPanel : TERMINAL_INPUT_COPY.pinPanel)} data-testid="terminal-desktop-shortcuts-pin"
                  onMouseDown={preventMouse} onClick={() => { const next = !pinned; setPinned(next); if (next) setPopoverOpen(false) }}
                />
                {onOpenManager ? <IconButton variant="ghost" size="xs" icon="sliders" label={t(TERMINAL_INPUT_COPY.shortcutDeckManage)} onMouseDown={preventMouse} onClick={() => { setPopoverOpen(false); onOpenManager() }} /> : null}
              </div>
            }
          />
          {desktopBindings.length === 0 ? (
            <EmptyState compact icon="zap" title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)} action={onOpenManager ? <Button variant="secondary" size="xs" onClick={onOpenManager}>{t(TERMINAL_INPUT_COPY.shortcutDeckManage)}</Button> : undefined} />
          ) : (
            <>
              <div className="term-shortcut-search-bar">
                <SearchBox
                  surface="subtle" size="sm" inputRef={searchInputRef} value={searchQuery} onChange={setSearchQuery}
                  onKeyDown={(e) => {
                    if (isImeComposingEvent(e)) return
                    if (e.key === 'Escape') { e.preventDefault(); setPopoverOpen(false); onReturnFocus?.(); return }
                    listNav.onKeyDown(e)
                  }}
                  placeholder={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)} ariaLabel={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)}
                />
              </div>
              {allAvailableProcesses.length > 0 ? (
                <ProcessScopeChips
                  ariaLabel={t(TERMINAL_INPUT_COPY.kbPresetScopeField)} size="xs" preventMouseDown
                  wrapperClassName="term-process-scope-bar term-process-scope-bar--popover" wrapperTestId="terminal-desktop-process-switcher"
                  processes={allAvailableProcesses} processTestIdPrefix="terminal-process-chip-"
                  isProcessSelected={(proc) => !showAllProcesses && partitioned.context.mode === 'manual' && partitioned.context.effectiveProcess === proc}
                  onSelectProcess={(proc) => { setShowAllProcesses(false); p.onProcessOverrideChange?.(proc) }}
                  leading={[{ id: 'auto', label: autoChipLabel, selected: !showAllProcesses && partitioned.context.mode === 'auto', testId: 'terminal-process-chip-auto', onSelect: () => { setShowAllProcesses(false); p.onProcessOverrideChange?.(null) } }]}
                  trailing={[{ id: 'all', label: t(TERMINAL_INPUT_COPY.kbProcessAllChip), selected: showAllProcesses, testId: 'terminal-process-chip-all', onSelect: () => setShowAllProcesses(true) }]}
                />
              ) : null}
              {flatOrdered.length === 0 ? <EmptyState compact icon="search" title={t(TERMINAL_INPUT_COPY.shortcutDeckNoMatch)} /> : (
                <KeybindingChipList variant="popover" sections={sections} runningId={runningId} disabled={disabled} activeIndex={listNav.activeIndex} getItemRef={listNav.getItemRef} onHoverIndex={listNav.hoverIndex} onSelect={runBinding} />
              )}
            </>
          )}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}

export interface DesktopMacroStripProps {
  disabled?: boolean; activePresetId?: string; activeProcess?: string; foregroundCommand?: string
  processOverride?: string | null; preferencesOverride?: TerminalPreferencesDoc
  onSendSequence: (sequence: string) => void; onInsertToSendBox?: (text: string) => void
  onOpenProcessSwitcher?: () => void; onOpenManager?: () => void; onUnpin?: () => void
}
export function DesktopMacroStrip({
  disabled = false, activePresetId, activeProcess, foregroundCommand, processOverride = null,
  preferencesOverride, onSendSequence, onInsertToSendBox, onOpenProcessSwitcher, onOpenManager, onUnpin,
}: DesktopMacroStripProps): ReactNode {
  const t = usePluginTranslator(), prefs = useTerminalPreferences(preferencesOverride)
  const { runningId, runBinding } = useKeybindingRunnerState(onSendSequence, disabled, onInsertToSendBox)
  const partitioned = useMemo(
    () => partitionKeybindingsByProcess(prefs.keybindings.filter((kb) => kb.showInDesktop !== false), { activePresetId, activeProcess, foregroundCommand, processOverride }),
    [prefs.keybindings, activePresetId, activeProcess, foregroundCommand, processOverride],
  )
  const isManual = partitioned.context.mode === 'manual'
  return (
    <div className="term-desktop-macro-strip" role="toolbar" tabIndex={-1} aria-label={t(TERMINAL_INPUT_COPY.desktopShortcuts)} data-testid="terminal-desktop-macro-strip" onMouseDown={preventMouse}>
      {partitioned.availableProcesses.length > 0 ? (
        <button
          type="button" className={`term-desktop-macro-scope-chip mono${isManual ? ' term-desktop-macro-scope-chip--manual' : ''}`}
          title={t(isManual ? TERMINAL_INPUT_COPY.kbProcessManualHint : TERMINAL_INPUT_COPY.kbProcessAutoHint)}
          data-testid="terminal-macro-strip-scope-chip" data-scope-mode={partitioned.context.mode} onMouseDown={preventMouse} onClick={() => onOpenProcessSwitcher?.()}
        >
          <span>{partitioned.context.effectiveProcess ?? t(TERMINAL_INPUT_COPY.kbProcessAutoChip)}</span>
        </button>
      ) : null}
      <KeybindingChipList variant="strip" matched={partitioned.matched} common={partitioned.common} emptyLabel={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)} runningId={runningId} disabled={disabled} onSelect={runBinding} />
      <div className="flex-row-sm shrink-0">
        {onOpenManager ? <IconButton variant="ghost" size="xs" icon="sliders" label={t(TERMINAL_INPUT_COPY.shortcutDeckManage)} onMouseDown={preventMouse} onClick={onOpenManager} /> : null}
        {onUnpin ? <IconButton variant="ghost" size="xs" icon="x" label={t(TERMINAL_INPUT_COPY.unpinPanel)} data-testid="terminal-desktop-macro-strip-unpin" onMouseDown={preventMouse} onClick={onUnpin} /> : null}
      </div>
    </div>
  )
}

// --- TerminalShortcutsDialog ---
export interface TerminalShortcutCreateSeed { readonly text: string; readonly process?: string }
export interface TerminalShortcutsDialogProps {
  open: boolean; inline?: boolean; onClose: () => void; initialTab?: TerminalShortcutsDialogTab
  initialMode?: 'list' | 'create'; initialCreateSeed?: TerminalShortcutCreateSeed | null
  preferencesOverride?: TerminalPreferencesDoc; presets?: readonly TerminalPreset[]
}
interface MacroDraftState {
  editorMode: MacroEditorMode; commandDraft: MacroCommandDraft; chordDraft: MacroChordDraft
  steps: TerminalKeybindingStep[]; selectedStepIdx: number | null; label: string; labelTouched: boolean
  icon: HelmxIconName; showInDesktop: boolean; pinToMobileBar: boolean; processes: string[]
}
const EMPTY_DRAFT: MacroDraftState = {
  editorMode: 'command', commandDraft: { text: '', dispatch: 'execute' },
  chordDraft: { ctrl: false, alt: false, shift: false, key: '' }, steps: [], selectedStepIdx: null,
  label: '', labelTouched: false, icon: 'zap', showInDesktop: true, pinToMobileBar: false, processes: [],
}

export function TerminalShortcutsDialog({
  open, inline, onClose, initialTab = 'macros', initialMode = 'list', initialCreateSeed = null, preferencesOverride, presets,
}: TerminalShortcutsDialogProps): ReactNode {
  const ctx = usePluginContext(), t = usePluginTranslator(), { active: screenActive } = useScreenTabHost()
  const drawerBodyRef = useRef<HTMLDivElement | null>(null)
  const prefs = useTerminalPreferences(preferencesOverride)
  const [activeTab, setActiveTab] = useState<TerminalShortcutsDialogTab>(initialTab)
  const [listSearch, setListSearch] = useState('')
  const [processFilter, setProcessFilter] = useState('all')
  const [editing, setEditing] = useState<'create' | TerminalKeybinding | null>(null)
  const [draft, setDraft] = useState<MacroDraftState>(EMPTY_DRAFT)
  const [recording, setRecording] = useState(false)
  const [optimisticBindings, setOptimisticBindings] = useState<TerminalKeybinding[] | null>(null)
  const [draftIds, setDraftIds] = useState<string[]>([])
  const [selectedKeybarId, setSelectedKeybarId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<TerminalKeybinding | null>(null)
  const [resetTarget, setResetTarget] = useState<'macros' | 'keybar' | null>(null)

  const patchDraft = (patch: Partial<MacroDraftState>): void => setDraft((prev) => ({ ...prev, ...patch }))
  const displayedBindings = optimisticBindings ?? prefs.keybindings
  const mobileBarSet = useMemo(() => new Set(prefs.mobileToolbarIds), [prefs.mobileToolbarIds])
  const isCoarsePointer = useMemo(() => isCoarsePointerDevice(), [])

  useEffect(() => { setOptimisticBindings(null) }, [prefs.keybindings])
  useEffect(() => { if (!screenActive) setRecording(false) }, [screenActive])

  const openCreateEditor = useCallback((opts?: { pinMobile?: boolean; seed?: TerminalShortcutCreateSeed | null; defaultProcess?: string }) => {
    const seed = opts?.seed ?? null, proc = normalizeProcessScope(seed?.process ?? opts?.defaultProcess)
    setActiveTab('macros'); setEditing('create'); setRecording(false); setErrorMessage(null)
    setDraft({
      ...EMPTY_DRAFT, commandDraft: seed ? { text: seed.text, dispatch: 'sendbox' } : { text: '', dispatch: 'execute' },
      pinToMobileBar: Boolean(opts?.pinMobile), processes: proc !== '' ? [proc] : [],
    })
  }, [])
  const openEditEditor = useCallback((b: TerminalKeybinding) => {
    const inf = inferMacroEditorDraft(b)
    setActiveTab('macros'); setEditing(b); setRecording(false); setErrorMessage(null)
    setDraft({
      editorMode: inf.mode, commandDraft: inf.command, chordDraft: inf.chord, steps: inf.steps, selectedStepIdx: null,
      label: b.label, labelTouched: true, icon: resolveShortcutIcon(b.icon), showInDesktop: b.showInDesktop !== false,
      pinToMobileBar: mobileBarSet.has(`kb:${b.id}`), processes: b.processes ? [...b.processes] : [],
    })
  }, [mobileBarSet])

  const prevOpenRef = useRef(false)
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!open) { setRecording(false); setResetTarget(null); return }
    if (!justOpened) return
    setActiveTab(initialTab); setListSearch(''); setProcessFilter('all'); setErrorMessage(null)
    setDeleteTarget(null); setResetTarget(null); setRecording(false); setDraftIds([...prefs.mobileToolbarIds]); setSelectedKeybarId(null)
    if (initialTab === 'macros' && (initialMode === 'create' || initialCreateSeed !== null)) openCreateEditor({ seed: initialCreateSeed })
    else setEditing(null)
  }, [open, initialTab, initialMode, initialCreateSeed, prefs.mobileToolbarIds, openCreateEditor])
  useEffect(() => {
    if (open) setDraftIds((prev) => (prev.length === 0 && prefs.mobileToolbarIds.length > 0 && activeTab !== 'keybar' ? [...prefs.mobileToolbarIds] : prev))
  }, [open, activeTab, prefs.mobileToolbarIds])

  const appendSteps = useCallback((nextItems: readonly TerminalKeybindingStep[]) => {
    if (nextItems.length === 0) return
    setDraft((prev) => prev.steps.length >= MAX_KEYBINDING_STEPS
      ? prev : { ...prev, steps: [...prev.steps, ...nextItems.slice(0, MAX_KEYBINDING_STEPS - prev.steps.length)] })
  }, [])

  useEffect(() => {
    if (!open || !screenActive || !editing || !recording || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposingEvent(event) || (drawerBodyRef.current && !isTerminalElementVisible(drawerBodyRef.current)) || isEditableTarget(document.activeElement)) return
      const step = keyboardEventToKeyStep(event)
      if (!step) return
      event.preventDefault(); event.stopPropagation()
      if (draft.editorMode === 'chord') {
        const inf = inferMacroEditorDraft({ steps: [step] })
        if (inf.mode === 'chord') patchDraft({ chordDraft: inf.chord })
        else if (step.kind === 'text' && step.value.length === 1) {
          patchDraft({ chordDraft: { ctrl: Boolean(event.ctrlKey), alt: Boolean(event.altKey), shift: Boolean(event.shiftKey), key: step.value } })
        }
        setRecording(false)
      } else appendSteps([step])
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): capture-phase macro chord recorder while recording is active (gated by screenActive/visibility/IME)
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, screenActive, editing, recording, draft.editorMode, appendSteps])

  const compiledMacro = useMemo((): { steps: TerminalKeybindingStep[]; target: TerminalKeybindingTarget } => (
    draft.editorMode === 'command' ? buildMacroStepsFromCommand(draft.commandDraft)
    : draft.editorMode === 'chord' ? { steps: buildMacroStepsFromChord(draft.chordDraft), target: 'terminal' }
    : { steps: draft.steps.map((s) => ({ ...s })), target: 'terminal' }
  ), [draft.editorMode, draft.commandDraft, draft.chordDraft, draft.steps])
  const autoSuggestedLabel = useMemo(
    () => suggestMacroLabel(draft.editorMode, draft.commandDraft, draft.chordDraft, compiledMacro.steps),
    [draft.editorMode, draft.commandDraft, draft.chordDraft, compiledMacro.steps],
  )
  const effectiveLabel = draft.labelTouched ? draft.label : draft.label || autoSuggestedLabel

  const handleModeChange = (nextMode: MacroEditorMode): void => {
    if (nextMode === draft.editorMode) return
    setRecording(false)
    setDraft((prev) => {
      if (nextMode === 'sequence') return { ...prev, editorMode: nextMode, steps: compiledMacro.steps.length > 0 ? compiledMacro.steps : prev.steps, selectedStepIdx: null }
      if (prev.editorMode === 'sequence' && prev.steps.length > 0) {
        const inf = inferMacroEditorDraft({ steps: prev.steps })
        if (nextMode === 'command') {
          if (inf.mode === 'command') return { ...prev, editorMode: nextMode, commandDraft: inf.command }
          const textOnly = extractKeybindingSendBoxText({ id: 'tmp', label: 'tmp', steps: prev.steps })
          if (textOnly !== '') return { ...prev, editorMode: nextMode, commandDraft: { ...prev.commandDraft, text: textOnly } }
        } else if (nextMode === 'chord' && inf.mode === 'chord') return { ...prev, editorMode: nextMode, chordDraft: inf.chord }
      }
      return { ...prev, editorMode: nextMode }
    })
  }

  const persistPreferences = async (payload: { keybindings?: TerminalKeybinding[]; mobileToolbarIds?: string[] }): Promise<boolean> => {
    setSaving(true); setErrorMessage(null)
    try { await ctx.callAction('preferences_save', payload); return true }
    catch (err) { setErrorMessage(formatErrorMessage(err)); return false }
    finally { setSaving(false) }
  }

  const handleSaveEditor = async (): Promise<void> => {
    const trimmedLabel = effectiveLabel.trim()
    if (trimmedLabel === '' || compiledMacro.steps.length === 0 || saving) return
    const nextItem: TerminalKeybinding = {
      id: editing === 'create' || editing === null ? `custom-${Date.now()}` : editing.id,
      label: trimmedLabel.slice(0, 48), icon: draft.icon, steps: compiledMacro.steps.map((s) => ({ ...s })), showInDesktop: draft.showInDesktop,
      ...(draft.processes.length > 0 ? { processes: draft.processes } : {}),
      ...(compiledMacro.target === 'sendbox' ? { target: 'sendbox' } : {}),
      ...(editing !== 'create' && editing?.builtin ? { builtin: true } : {}),
    }
    const nextKeybindings = prefs.keybindings.some((x) => x.id === nextItem.id)
      ? prefs.keybindings.map((x) => (x.id === nextItem.id ? nextItem : x)) : [...prefs.keybindings, nextItem]
    const nextToolbarIds = syncToolbarToken(prefs.mobileToolbarIds, `kb:${nextItem.id}`, draft.pinToMobileBar)
    if (await persistPreferences({ keybindings: nextKeybindings, ...(nextToolbarIds !== undefined ? { mobileToolbarIds: nextToolbarIds } : {}) })) {
      if (nextToolbarIds !== undefined) setDraftIds(nextToolbarIds)
      setRecording(false); setEditing(null)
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
    const id = deleteTarget.id, nextToolbarIds = syncToolbarToken(prefs.mobileToolbarIds, `kb:${id}`, false)
    if (await persistPreferences({ keybindings: prefs.keybindings.filter((x) => x.id !== id), ...(nextToolbarIds !== undefined ? { mobileToolbarIds: nextToolbarIds } : {}) })) {
      if (nextToolbarIds !== undefined) setDraftIds(nextToolbarIds)
      setDeleteTarget(null)
      if (editing !== 'create' && editing?.id === id) setEditing(null)
    }
  }
  const handleConfirmReset = async (): Promise<void> => {
    if (saving || resetTarget === null) return
    if (resetTarget === 'macros') {
      if (await persistPreferences({ keybindings: cloneDefaultKeybindings() })) setResetTarget(null)
    } else {
      const defaults = [...DEFAULT_MOBILE_TOOLBAR_IDS]
      setDraftIds(defaults); setSelectedKeybarId(null); setResetTarget(null)
      await persistPreferences({ mobileToolbarIds: defaults })
    }
  }

  const keybarDirty = useMemo(() => !sameStringArray(draftIds, prefs.mobileToolbarIds), [draftIds, prefs.mobileToolbarIds])
  const availableProcesses = useMemo(() => collectConfiguredProcessScopes(displayedBindings), [displayedBindings])
  const effectiveProcessFilter = processFilter === 'all' || processFilter === 'common' || availableProcesses.includes(processFilter) ? processFilter : 'all'
  const filteredList = useMemo(
    () => displayedBindings.map((kb, originalIndex) => ({ kb, originalIndex })).filter(({ kb }) => {
      if (effectiveProcessFilter === 'common' && kb.processes?.length) return false
      if (effectiveProcessFilter !== 'all' && effectiveProcessFilter !== 'common' && !kb.processes?.includes(effectiveProcessFilter)) return false
      return matchesShortcutQuery(kb, listSearch)
    }),
    [displayedBindings, listSearch, effectiveProcessFilter],
  )
  const activeCreateProcess = effectiveProcessFilter !== 'all' && effectiveProcessFilter !== 'common' ? effectiveProcessFilter : undefined
  const isEditing = activeTab === 'macros' && editing !== null, isEditingExisting = isEditing && editing !== 'create'
  const canSaveMacro = !saving && effectiveLabel.trim() !== '' && compiledMacro.steps.length > 0
  const closeEditor = (): void => { setRecording(false); setEditing(null) }
  const dialogBase = { inline, danger: true, pending: saving }

  return (
    <>
      <ModalDialog size="lg" fullscreenOnMobile
        open={open} onClose={onClose} inline={inline} closeWatcher={false}
        title={isEditing ? (isEditingExisting ? editing.label : t(TERMINAL_INPUT_COPY.kbNewTitle)) : t(TERMINAL_INPUT_COPY.unifiedManagerTitle)}
        initialFocus={isEditing ? 'first-field' : 'container'}
        onSubmit={isEditing && canSaveMacro ? () => void handleSaveEditor() : undefined}
        onEscapeKeyDown={(event) => { if (isEditing) { event.preventDefault(); closeEditor() } }}
        footer={
          <div className="flex-row-sm w-full">
            {isEditing ? (
              isEditingExisting ? <Button variant="danger" size="sm" icon="trash-2" disabled={saving} onClick={() => setDeleteTarget(editing)}>{t(TERMINAL_INPUT_COPY.kbDelete)}</Button> : null
            ) : (
              <Button variant="secondary" size="sm" icon="rotate-ccw" disabled={saving} data-testid={activeTab === 'macros' ? 'terminal-kb-reset-defaults' : 'terminal-toolbar-reset-defaults'} onClick={() => setResetTarget(activeTab)}>
                {t(TERMINAL_INPUT_COPY.kbResetDefaults)}
              </Button>
            )}
            <div className="flex-1" />
            {isEditing ? (
              <>
                <Button variant="ghost" size="sm" disabled={saving} onClick={closeEditor}>{t(TERMINAL_INPUT_COPY.cancel)}</Button>
                <Button variant="primary" size="sm" pending={saving} disabled={!canSaveMacro} data-testid="terminal-kb-save-btn" onClick={() => void handleSaveEditor()}>{t(TERMINAL_INPUT_COPY.save)}</Button>
              </>
            ) : activeTab === 'macros' ? (
              <Button variant="primary" size="sm" icon="plus" disabled={saving} data-testid="terminal-kb-new-btn" onClick={() => openCreateEditor({ defaultProcess: activeCreateProcess })}>{t(TERMINAL_INPUT_COPY.kbNewButton)}</Button>
            ) : (
              <>
                <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t(TERMINAL_INPUT_COPY.cancel)}</Button>
                <Button variant="primary" size="sm" pending={saving} disabled={!keybarDirty} data-testid="terminal-toolbar-save-btn" onClick={async () => { if (!saving && (await persistPreferences({ mobileToolbarIds: draftIds }))) onClose() }}>
                  {t(TERMINAL_INPUT_COPY.save)}
                </Button>
              </>
            )}
          </div>
        }
      >
        <div
          ref={drawerBodyRef}
          data-testid={activeTab === 'keybar' ? 'terminal-toolbar-manager-drawer' : 'terminal-keybinding-manager-drawer'}
        >
          <Stack gap="md">
            {!isEditing ? (
              <Tabs variant="underline" value={activeTab} onValueChange={(next) => { if (next === 'macros' || next === 'keybar') { setActiveTab(next); setErrorMessage(null) } }}>
                <TabsList scrollable>
                  <TabsTrigger value="macros" data-testid="terminal-shortcuts-tab-macros">{t(TERMINAL_INPUT_COPY.unifiedTabMacros)}<TabCount>{displayedBindings.length}</TabCount></TabsTrigger>
                  <TabsTrigger value="keybar" data-testid="terminal-shortcuts-tab-keybar">{t(TERMINAL_INPUT_COPY.unifiedTabKeybar)}<TabCount>{draftIds.length}</TabCount></TabsTrigger>
                </TabsList>
              </Tabs>
            ) : null}
            {errorMessage ? <Callout tone="err">{errorMessage}</Callout> : null}
            {activeTab === 'macros' && !isEditing ? (
              <MacroListView
                bindings={displayedBindings} filteredList={filteredList} listSearch={listSearch} onListSearchChange={setListSearch}
                availableProcesses={availableProcesses} processFilter={effectiveProcessFilter} onProcessFilterChange={setProcessFilter}
                mobileBarSet={mobileBarSet} saving={saving} onCreate={() => openCreateEditor({ defaultProcess: activeCreateProcess })}
                onEdit={openEditEditor} onDelete={setDeleteTarget} onReorder={(from, to) => void handleReorderMacros(from, to)}
              />
            ) : activeTab === 'macros' && isEditing ? (
              <MacroEditorForm
                {...draft} isEditingExisting={isEditingExisting} isCoarsePointer={isCoarsePointer} effectiveLabel={effectiveLabel}
                knownProcesses={availableProcesses} presets={presets} recording={recording} onBack={closeEditor}
                onApplyTemplate={(tpl: KeybindingQuickTemplate) => {
                  const inf = inferMacroEditorDraft({ steps: tpl.steps.map((s) => ({ ...s })) })
                  patchDraft({ editorMode: inf.mode, commandDraft: inf.command, chordDraft: inf.chord, steps: inf.steps, label: tpl.label, labelTouched: true, icon: tpl.icon, selectedStepIdx: null })
                }}
                onModeChange={handleModeChange}
                onCommandDraftChange={(fn) => setDraft((prev) => ({ ...prev, commandDraft: fn(prev.commandDraft) }))}
                onChordDraftChange={(fn) => setDraft((prev) => ({ ...prev, chordDraft: fn(prev.chordDraft) }))}
                onToggleRecording={() => setRecording((prev) => { if (!prev && document.activeElement instanceof HTMLElement) document.activeElement.blur(); return !prev })}
                onClearSteps={() => patchDraft({ steps: [], selectedStepIdx: null })}
                onSelectStep={(selectedStepIdx) => patchDraft({ selectedStepIdx })}
                onMoveSelectedStep={(delta) => setDraft((prev) => {
                  if (prev.selectedStepIdx === null) return prev
                  const nextIdx = prev.selectedStepIdx + delta
                  return nextIdx < 0 || nextIdx >= prev.steps.length ? prev : { ...prev, steps: moveArrayItem(prev.steps, prev.selectedStepIdx, nextIdx), selectedStepIdx: nextIdx }
                })}
                onDeleteSelectedStep={() => setDraft((prev) => prev.selectedStepIdx === null ? prev : { ...prev, steps: prev.steps.filter((_, i) => i !== prev.selectedStepIdx), selectedStepIdx: null })}
                onUpdateSelectedStepValue={(val) => setDraft((prev) => prev.selectedStepIdx === null ? prev : {
                  ...prev,
                  steps: prev.steps.map((step, i) => {
                    if (i !== prev.selectedStepIdx) return step
                    if (step.kind === 'delay') { const ms = clampDelayMs(val); return { kind: 'delay', value: String(ms), delayMs: ms } }
                    return { ...step, value: val }
                  }),
                })}
                onAppendSteps={appendSteps}
                onLabelChange={(label) => patchDraft({ labelTouched: true, label })}
                onIconChange={(icon) => patchDraft({ icon })}
                onPinToMobileBarChange={(pinToMobileBar) => patchDraft({ pinToMobileBar })}
                onShowInDesktopChange={(showInDesktop) => patchDraft({ showInDesktop })}
                onToggleProcess={(proc) => setDraft((prev) => ({ ...prev, processes: prev.processes.includes(proc) ? prev.processes.filter((x) => x !== proc) : [...prev.processes, proc].slice(0, 16) }))}
                onAddProcesses={(nextProcs) => setDraft((prev) => {
                  const next = [...prev.processes]
                  for (const proc of nextProcs) if (!next.includes(proc) && next.length < 16) next.push(proc)
                  return { ...prev, processes: next }
                })}
              />
            ) : (
              <MobileKeybarEditor
                draftIds={draftIds} keybindings={prefs.keybindings} selectedKeybarId={selectedKeybarId} onSelectKeybarId={setSelectedKeybarId}
                onToggleItem={(id) => setDraftIds((prev) => {
                  if (prev.includes(id)) { if (selectedKeybarId === id) setSelectedKeybarId(null); return prev.filter((x) => x !== id) }
                  return [...prev, id]
                })}
                onMoveItem={(from, to) => setDraftIds((prev) => moveArrayItem(prev, from, to))}
                onCreatePinnedMacro={() => openCreateEditor({ pinMobile: true })}
              />
            )}
          </Stack>
        </div>
      </ModalDialog>
      <>
          <ConfirmDialog {...dialogBase} open={deleteTarget !== null} onOpenChange={(next) => { if (!next) setDeleteTarget(null) }} title={t(TERMINAL_INPUT_COPY.kbDeleteConfirmTitle)} description={t(TERMINAL_INPUT_COPY.kbDeleteConfirmDesc)} confirmText={t(TERMINAL_INPUT_COPY.kbDelete)} onConfirm={() => void handleConfirmDelete()} />
          <ConfirmDialog
            {...dialogBase} open={resetTarget !== null} onOpenChange={(next) => { if (!next) setResetTarget(null) }}
            title={t(resetTarget === 'keybar' ? TERMINAL_INPUT_COPY.toolbarResetConfirmTitle : TERMINAL_INPUT_COPY.kbResetConfirmTitle)}
            description={t(resetTarget === 'keybar' ? TERMINAL_INPUT_COPY.toolbarResetConfirmDesc : TERMINAL_INPUT_COPY.kbResetConfirmDesc)}
            confirmText={t(TERMINAL_INPUT_COPY.kbResetDefaults)} cancelText={t(TERMINAL_INPUT_COPY.cancel)} onConfirm={() => void handleConfirmReset()}
          />
        </>
    </>
  )
}
