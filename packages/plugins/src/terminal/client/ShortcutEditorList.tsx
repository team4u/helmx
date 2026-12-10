/**
 * Extracted views for `TerminalShortcutsDrawer`:
 * - `MacroListView`: searchable, pointer/HTML5 drag-reorderable macro list;
 * - `MacroEditorForm`: Intent-First 3-mode editor (`Command / Text` | `Key Chord` | `Multi-Step`);
 * - `MobileKeybarEditor`: WYSIWYG wrapping preview tray (2D touch drag + tap bar) & localized pools.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  Fragment,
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
  Card,
  EmptyState,
  Field,
  HelmxIcon,
  HelperText,
  IconButton,
  Input,
  Kbd,
  List,
  ListRow,
  SearchBox,
  SegmentedControl,
  Stack,
  Switch,
  TemplateSlotBuilderPopover,
  Textarea,
  ToggleChip,
  ToggleChipGroup,
  type HelmxIconName,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { TerminalPreset } from './types.ts'
import {
  BUILTIN_MOBILE_TOOLBAR_ITEMS,
  CHORD_BASE_KEY_OPTIONS,
  KEYBINDING_QUICK_TEMPLATES,
  MAX_KEYBINDING_STEPS,
  SHORTCUT_ICON_OPTIONS,
  TERMINAL_INPUT_COPY,
  TERMINAL_TEMPLATE_SLOT_FORMATS,
  clampDelayMs,
  formatKeybindingStep,
  formatKeybindingStepsSummary,
  formatMacroChordLabel,
  getStepDelayMs,
  getToolbarItemLocalizedLabel,
  isCompactShortcutKbd,
  isShortcutSummaryRedundant,
  normalizeProcessScope,
  parseProcessScopesInput,
  resolveMobileToolbarItem,
  type KeybindingQuickTemplate,
  type MacroChordDraft,
  type MacroCommandDispatchMode,
  type MacroCommandDraft,
  type MacroEditorMode,
  type TerminalKeybinding,
  type TerminalKeybindingStep,
} from './keybindings.ts'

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

const FN_PICKER_KEYS: readonly string[] = Array.from({ length: 12 }, (_, i) => `F${i + 1}`)
const ALPHA_LETTERS: readonly string[] = 'abcdefghijklmnopqrstuvwxyz'.split('')
const DELAY_PRESETS_MS: readonly number[] = [40, 100, 200, 500]
const TOOL_MOD_ITEMS = BUILTIN_MOBILE_TOOLBAR_ITEMS.filter(
  (item) => item.category === 'tool' || item.category === 'modifier',
)
const TERMINAL_KEY_ITEMS = BUILTIN_MOBILE_TOOLBAR_ITEMS.filter((item) => item.category === 'key')

type PickerTabId = 'nav' | 'fn' | 'mod' | 'text'

function resolveShortcutIcon(icon: string | undefined): HelmxIconName {
  return icon && (SHORTCUT_ICON_OPTIONS as readonly string[]).includes(icon)
    ? (icon as HelmxIconName)
    : 'zap'
}

function trySetPointerCapture(el: HTMLElement, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId)
  } catch {
    /* ignore synthetic pointer capture errors */
  }
}

function tryReleasePointerCapture(el: HTMLElement, pointerId: number): void {
  try {
    if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId)
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// MacroListView
// ---------------------------------------------------------------------------

export interface MacroListViewProps {
  bindings: readonly TerminalKeybinding[]
  filteredList: readonly { kb: TerminalKeybinding; originalIndex: number }[]
  listSearch: string
  onListSearchChange: (next: string) => void
  availableProcesses?: readonly string[]
  processFilter?: string
  onProcessFilterChange?: (next: string) => void
  mobileBarSet: ReadonlySet<string>
  saving: boolean
  onCreate: () => void
  onEdit: (kb: TerminalKeybinding) => void
  onDelete: (kb: TerminalKeybinding) => void
  onReorder: (from: number, to: number) => void
}

export function MacroListView({
  bindings,
  filteredList,
  listSearch,
  onListSearchChange,
  availableProcesses = [],
  processFilter = 'all',
  onProcessFilterChange,
  mobileBarSet,
  saving,
  onCreate,
  onEdit,
  onDelete,
  onReorder,
}: MacroListViewProps): ReactNode {
  const t = usePluginTranslator()
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const ptrDragRef = useRef<{ from: number; over: number } | null>(null)
  const reorderEnabled = listSearch.trim() === '' && processFilter === 'all' && !saving

  const handlePointerDown = (index: number, e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (!reorderEnabled || (e.pointerType === 'mouse' && e.button !== 0)) return
    e.preventDefault()
    ptrDragRef.current = { from: index, over: index }
    setDragIdx(index)
    setDragOverIdx(index)
    trySetPointerCapture(e.currentTarget, e.pointerId)
  }

  const handlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const drag = ptrDragRef.current
    if (!drag || !listRef.current) return
    const rows = listRef.current.querySelectorAll<HTMLElement>('[data-macro-row-index]')
    let targetIdx = drag.from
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
    if (drag.over !== targetIdx) {
      drag.over = targetIdx
      setDragOverIdx(targetIdx)
    }
  }

  const handlePointerEnd = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const drag = ptrDragRef.current
    ptrDragRef.current = null
    tryReleasePointerCapture(e.currentTarget, e.pointerId)
    setDragIdx(null)
    setDragOverIdx(null)
    if (drag && drag.from !== drag.over) onReorder(drag.from, drag.over)
  }

  const handleKeyboardReorder = (
    kbId: string,
    from: number,
    delta: -1 | 1,
    focusKind: 'handle' | 'up' | 'down',
  ): void => {
    const to = from + delta
    if (to < 0 || to >= bindings.length || !reorderEnabled) return
    onReorder(from, to)
    const restoreFocus = (): void => {
      const root = listRef.current
      if (!root) return
      const selector =
        focusKind === 'handle'
          ? `[data-macro-handle-id="${kbId}"]`
          : focusKind === 'up'
            ? `[data-macro-move-up-id="${kbId}"]`
            : `[data-macro-move-down-id="${kbId}"]`
      const preferred = root.querySelector<HTMLElement>(selector)
      if (preferred && !(preferred as HTMLButtonElement).disabled) {
        preferred.focus()
        return
      }
      const fallback = root.querySelector<HTMLElement>(
        `[data-macro-handle-id="${kbId}"], [data-macro-move-up-id="${kbId}"]:not([disabled]), [data-macro-move-down-id="${kbId}"]:not([disabled])`,
      )
      fallback?.focus()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreFocus)
    else setTimeout(restoreFocus, 0)
  }

  const handleRowReorderKeyDown = (
    kbId: string,
    index: number,
    focusKind: 'handle' | 'up' | 'down',
    e: ReactKeyboardEvent<HTMLElement>,
  ): void => {
    if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      handleKeyboardReorder(kbId, index, -1, focusKind)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      handleKeyboardReorder(kbId, index, 1, focusKind)
    }
  }

  if (bindings.length === 0) {
    return (
      <EmptyState
        compact
        icon="zap"
        title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}
        action={
          <Button variant="primary" size="sm" icon="plus" onClick={onCreate}>
            {t(TERMINAL_INPUT_COPY.kbNewButton)}
          </Button>
        }
      />
    )
  }

  return (
    <Stack gap="sm">
      <SearchBox
        surface="subtle"
        size="sm"
        value={listSearch}
        onChange={onListSearchChange}
        placeholder={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)}
        ariaLabel={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)}
      />
      {availableProcesses.length > 0 && onProcessFilterChange ? (
        <div className="term-process-scope-bar" data-testid="terminal-kb-process-filter">
          <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)}>
            <ToggleChip
              size="xs"
              selected={processFilter === 'all'}
              data-testid="terminal-kb-filter-all"
              onClick={() => onProcessFilterChange('all')}
            >
              {t(TERMINAL_INPUT_COPY.kbFilterAll)}
            </ToggleChip>
            <ToggleChip
              size="xs"
              selected={processFilter === 'common'}
              data-testid="terminal-kb-filter-common"
              onClick={() => onProcessFilterChange('common')}
            >
              {t(TERMINAL_INPUT_COPY.kbFilterCommon)}
            </ToggleChip>
            {availableProcesses.map((proc) => (
              <ToggleChip
                key={proc}
                size="xs"
                mono
                selected={processFilter === proc}
                data-testid={`terminal-kb-filter-${proc}`}
                onClick={() => onProcessFilterChange(proc)}
              >
                {proc}
              </ToggleChip>
            ))}
          </ToggleChipGroup>
        </div>
      ) : null}
      {filteredList.length === 0 ? (
        <EmptyState compact icon="search" title={t(TERMINAL_INPUT_COPY.shortcutDeckNoMatch)} />
      ) : (
        <div ref={listRef}>
          <List label={t(TERMINAL_INPUT_COPY.kbManagerTitle)}>
            {filteredList.map(({ kb, originalIndex }) => {
              const summary = formatKeybindingStepsSummary(kb.steps)
              const redundant = isShortcutSummaryRedundant(kb.label, summary)
              const compactKbd = !redundant && isCompactShortcutKbd(kb.steps, summary)
              const pinnedOnBar = mobileBarSet.has(`kb:${kb.id}`)
              const canDrag = reorderEnabled
              const processBadges = kb.processes ?? []
              return (
                <div
                  key={kb.id}
                  draggable={canDrag}
                  data-macro-row-index={originalIndex}
                  onDragStart={(e) => {
                    if (!canDrag) return
                    setDragIdx(originalIndex)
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
                    if (dragOverIdx !== originalIndex) setDragOverIdx(originalIndex)
                  }}
                  onDrop={(e) => {
                    if (!canDrag) return
                    e.preventDefault()
                    const from = dragIdx
                    setDragIdx(null)
                    setDragOverIdx(null)
                    if (from !== null && from !== originalIndex) onReorder(from, originalIndex)
                  }}
                  onDragEnd={() => {
                    setDragIdx(null)
                    setDragOverIdx(null)
                  }}
                  className={`term-toolbar-mgr-drag term-macro-drag-item${dragOverIdx === originalIndex ? ' term-toolbar-mgr-drag--over' : ''}`}
                >
                  {canDrag ? (
                    <button
                      type="button"
                      className="term-toolbar-drag-handle term-macro-drag-handle"
                      data-macro-handle-id={kb.id}
                      aria-label={t(TERMINAL_INPUT_COPY.toolbarActiveHint)}
                      onKeyDown={(e) => handleRowReorderKeyDown(kb.id, originalIndex, 'handle', e)}
                      onPointerDown={(e) => handlePointerDown(originalIndex, e)}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerEnd}
                      onPointerCancel={handlePointerEnd}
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
                      pinnedOnBar || kb.target === 'sendbox' || processBadges.length > 0 ? (
                        <div className="flex-row-sm shrink-0 flex-wrap">
                          {processBadges.slice(0, 2).map((proc) => (
                            <Badge key={proc} tone="neutral" className="mono">
                              {proc}
                            </Badge>
                          ))}
                          {processBadges.length > 2 ? (
                            <Badge tone="neutral" className="mono">
                              +{processBadges.length - 2}
                            </Badge>
                          ) : null}
                          {pinnedOnBar ? (
                            <Badge tone="accent">{t(TERMINAL_INPUT_COPY.kbOnMobileBarBadge)}</Badge>
                          ) : null}
                          {kb.target === 'sendbox' ? (
                            <Badge tone="neutral">
                              {t(TERMINAL_INPUT_COPY.kbInsertIntoSendBoxBadge)}
                            </Badge>
                          ) : null}
                        </div>
                      ) : undefined
                    }
                    onSelect={() => onEdit(kb)}
                    actions={
                      <>
                        {canDrag ? (
                          <>
                            <IconButton
                              variant="ghost"
                              size="xs"
                              icon="arrow-up"
                              label={t(TERMINAL_INPUT_COPY.kbMoveUp)}
                              disabled={saving || originalIndex === 0}
                              data-macro-move-up-id={kb.id}
                              data-testid={`terminal-kb-move-up-${kb.id}`}
                              onClick={() => handleKeyboardReorder(kb.id, originalIndex, -1, 'up')}
                            />
                            <IconButton
                              variant="ghost"
                              size="xs"
                              icon="arrow-down"
                              label={t(TERMINAL_INPUT_COPY.kbMoveDown)}
                              disabled={saving || originalIndex === bindings.length - 1}
                              data-macro-move-down-id={kb.id}
                              data-testid={`terminal-kb-move-down-${kb.id}`}
                              onClick={() => handleKeyboardReorder(kb.id, originalIndex, 1, 'down')}
                            />
                          </>
                        ) : null}
                        <IconButton
                          variant="ghost"
                          size="xs"
                          icon="trash-2"
                          label={t(TERMINAL_INPUT_COPY.kbDelete)}
                          disabled={saving}
                          onClick={() => onDelete(kb)}
                        />
                      </>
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
}

// ---------------------------------------------------------------------------
// MacroEditorForm
// ---------------------------------------------------------------------------

export interface MacroEditorFormProps {
  isEditingExisting: boolean
  isCoarsePointer: boolean
  editorMode: MacroEditorMode
  commandDraft: MacroCommandDraft
  chordDraft: MacroChordDraft
  steps: readonly TerminalKeybindingStep[]
  selectedStepIdx: number | null
  label: string
  effectiveLabel: string
  labelTouched: boolean
  icon: HelmxIconName
  showInDesktop: boolean
  pinToMobileBar: boolean
  processes: readonly string[]
  knownProcesses?: readonly string[]
  presets?: readonly TerminalPreset[]
  recording: boolean
  onBack: () => void
  onApplyTemplate: (tpl: KeybindingQuickTemplate) => void
  onModeChange: (mode: MacroEditorMode) => void
  onCommandDraftChange: (updater: (prev: MacroCommandDraft) => MacroCommandDraft) => void
  onChordDraftChange: (updater: (prev: MacroChordDraft) => MacroChordDraft) => void
  onToggleRecording: () => void
  onClearSteps: () => void
  onSelectStep: (idx: number | null) => void
  onMoveSelectedStep: (delta: -1 | 1) => void
  onDeleteSelectedStep: () => void
  onUpdateSelectedStepValue: (next: string) => void
  onAppendSteps: (items: readonly TerminalKeybindingStep[]) => void
  onLabelChange: (next: string) => void
  onIconChange: (next: HelmxIconName) => void
  onPinToMobileBarChange: (next: boolean) => void
  onShowInDesktopChange: (next: boolean) => void
  onToggleProcess: (processName: string) => void
  onAddProcesses: (processNames: readonly string[]) => void
}

export function MacroEditorForm({
  isEditingExisting,
  isCoarsePointer,
  editorMode,
  commandDraft,
  chordDraft,
  steps,
  selectedStepIdx,
  label,
  effectiveLabel,
  labelTouched,
  icon,
  showInDesktop,
  pinToMobileBar,
  processes,
  knownProcesses,
  presets,
  recording,
  onBack,
  onApplyTemplate,
  onModeChange,
  onCommandDraftChange,
  onChordDraftChange,
  onToggleRecording,
  onClearSteps,
  onSelectStep,
  onMoveSelectedStep,
  onDeleteSelectedStep,
  onUpdateSelectedStepValue,
  onAppendSteps,
  onLabelChange,
  onIconChange,
  onPinToMobileBarChange,
  onShowInDesktopChange,
  onToggleProcess,
  onAddProcesses,
}: MacroEditorFormProps): ReactNode {
  const t = usePluginTranslator()
  const [pickerTab, setPickerTab] = useState<PickerTabId>('nav')
  const [modPrefix, setModPrefix] = useState<'C-' | 'M-'>('C-')
  const [textDraft, setTextDraft] = useState('')
  const [delayDraft, setDelayDraft] = useState('40')
  const [rawDraft, setRawDraft] = useState('')
  const [customProcessDraft, setCustomProcessDraft] = useState('')
  const [showRawBuilder, setShowRawBuilder] = useState(() => steps.some((s) => s.kind === 'raw'))
  const [slotBuilderOpen, setSlotBuilderOpen] = useState(false)
  const commandTextareaRef = useRef<HTMLTextAreaElement | null>(null)

  const handleCommitCustomProcess = (): void => {
    const parsed = parseProcessScopesInput(customProcessDraft)
    if (parsed.length === 0) return
    onAddProcesses(parsed)
    setCustomProcessDraft('')
  }

  const processChipCandidates: Array<{ id: string; label: string }> = []
  const seenCandidates = new Set<string>()
  const pushCandidate = (rawId: string, displayLabel?: string): void => {
    const norm = normalizeProcessScope(rawId)
    if (norm === '' || seenCandidates.has(norm)) return
    seenCandidates.add(norm)
    processChipCandidates.push({ id: norm, label: displayLabel ?? norm })
  }
  for (const p of presets ?? []) pushCandidate(p.id, p.id)
  for (const kp of knownProcesses ?? []) pushCandidate(kp, kp)
  for (const selected of processes) pushCandidate(selected, selected)

  const handleInsertSlotToken = (token: string): void => {
    const el = commandTextareaRef.current
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      const start = el.selectionStart
      const end = el.selectionEnd
      const nextCursor = start + token.length
      onCommandDraftChange((prev) => ({
        ...prev,
        text: `${prev.text.slice(0, start)}${token}${prev.text.slice(end)}`,
      }))
      setTimeout(() => {
        if (el.isConnected) {
          el.focus()
          try {
            el.setSelectionRange(nextCursor, nextCursor)
          } catch {
            /* ignore detached selection errors */
          }
        }
      }, 0)
      return
    }
    onCommandDraftChange((prev) => ({ ...prev, text: `${prev.text}${token}` }))
  }

  const recordButton = !isCoarsePointer ? (
    <Button
      variant={recording ? 'primary' : 'secondary'}
      size="xs"
      icon="key"
      aria-pressed={recording}
      onClick={onToggleRecording}
    >
      {recording ? t(TERMINAL_INPUT_COPY.kbRecordListening) : t(TERMINAL_INPUT_COPY.kbRecordStart)}
    </Button>
  ) : null

  const selectedStep = selectedStepIdx !== null ? steps[selectedStepIdx] : undefined

  return (
    <Stack gap="md">
      <div className="flex-row-sm">
        <Button
          variant="inline"
          size="xs"
          icon="chevron-left"
          data-testid="terminal-kb-back-btn"
          onClick={onBack}
        >
          {t(TERMINAL_INPUT_COPY.kbBackToList)}
        </Button>
      </div>

      {!isEditingExisting ? (
        <Card variant="subtle">
          <Stack gap="sm">
            <span className="text-muted">{t(TERMINAL_INPUT_COPY.kbQuickTemplates)}</span>
            <div className="flex-row-sm flex-wrap">
              {KEYBINDING_QUICK_TEMPLATES.map((tpl) => (
                <Button
                  key={tpl.id}
                  variant="secondary"
                  size="xs"
                  icon={tpl.icon}
                  onClick={() => onApplyTemplate(tpl)}
                >
                  {tpl.label}
                </Button>
              ))}
            </div>
          </Stack>
        </Card>
      ) : null}

      <Field label={t(TERMINAL_INPUT_COPY.kbModeField)} htmlFor={false}>
        <SegmentedControl<MacroEditorMode>
          size="sm"
          value={editorMode}
          onValueChange={onModeChange}
          items={[
            { value: 'command', label: t(TERMINAL_INPUT_COPY.kbModeCommand) },
            { value: 'chord', label: t(TERMINAL_INPUT_COPY.kbModeChord) },
            { value: 'sequence', label: t(TERMINAL_INPUT_COPY.kbModeSequence) },
          ]}
        />
      </Field>

      {editorMode === 'command' ? (
        <Card variant="subtle">
          <Stack gap="md">
            <Field label={t(TERMINAL_INPUT_COPY.kbTextInput)} required>
              <Stack gap="xs">
                {commandDraft.dispatch === 'sendbox' ? (
                  <div className="flex-row-sm flex-wrap">
                    <TemplateSlotBuilderPopover
                      open={slotBuilderOpen}
                      onOpenChange={setSlotBuilderOpen}
                      showTriggerButton
                      allowedFormats={TERMINAL_TEMPLATE_SLOT_FORMATS}
                      onInsertToken={handleInsertSlotToken}
                      onCancelFocusEditor={() => commandTextareaRef.current?.focus()}
                    />
                  </div>
                ) : null}
                <Textarea
                  ref={commandTextareaRef}
                  mono
                  rows={commandDraft.dispatch === 'sendbox' ? 4 : 2}
                  value={commandDraft.text}
                  placeholder={t(TERMINAL_INPUT_COPY.kbCommandPlaceholder)}
                  data-testid="terminal-kb-command-input"
                  onChange={(e) => onCommandDraftChange((prev) => ({ ...prev, text: e.target.value }))}
                />
                {commandDraft.dispatch === 'sendbox' ? (
                  <HelperText>{t(TERMINAL_INPUT_COPY.kbSlotHelperHint)}</HelperText>
                ) : null}
              </Stack>
            </Field>
            <Field label={t(TERMINAL_INPUT_COPY.kbTargetField)} htmlFor={false}>
              <SegmentedControl<MacroCommandDispatchMode>
                size="sm"
                value={commandDraft.dispatch}
                onValueChange={(next) =>
                  onCommandDraftChange((prev) => ({ ...prev, dispatch: next }))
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
        <Card variant="subtle">
          <Stack gap="sm">
            <div className="flex-row-sm flex-wrap">
              <strong>{t(TERMINAL_INPUT_COPY.kbChordModifiersLabel)}</strong>
              <div className="flex-1" />
              {formatMacroChordLabel(chordDraft) !== '' ? (
                <Kbd size="md">{formatMacroChordLabel(chordDraft)}</Kbd>
              ) : null}
              {recordButton}
            </div>
            <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbChordModifiersLabel)}>
              {(['ctrl', 'alt', 'shift'] as const).map((mod) => (
                <ToggleChip
                  key={mod}
                  mono
                  selected={chordDraft[mod]}
                  onClick={() => onChordDraftChange((prev) => ({ ...prev, [mod]: !prev[mod] }))}
                >
                  {mod === 'ctrl' ? 'Ctrl' : mod === 'alt' ? 'Alt' : 'Shift'}
                </ToggleChip>
              ))}
            </ToggleChipGroup>
            <Field label={t(TERMINAL_INPUT_COPY.kbChordKeyLabel)} htmlFor={false}>
              <Stack gap="xs">
                <Input
                  size="sm"
                  mono
                  value={chordDraft.key.length === 1 ? chordDraft.key : ''}
                  placeholder={t(TERMINAL_INPUT_COPY.kbChordCharPlaceholder)}
                  data-testid="terminal-kb-chord-char"
                  onChange={(e) =>
                    onChordDraftChange((prev) => ({ ...prev, key: e.target.value.slice(-1) }))
                  }
                />
                <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbChordKeyLabel)}>
                  {CHORD_BASE_KEY_OPTIONS.map((opt) => (
                    <ToggleChip
                      key={opt.key}
                      mono
                      selected={chordDraft.key === opt.key}
                      onClick={() => onChordDraftChange((prev) => ({ ...prev, key: opt.key }))}
                    >
                      {opt.label}
                    </ToggleChip>
                  ))}
                </ToggleChipGroup>
              </Stack>
            </Field>
          </Stack>
        </Card>
      ) : (
        <>
          <Card variant="subtle">
            <Stack gap="sm">
              <div className="flex-row-sm flex-wrap">
                <span>
                  {t(TERMINAL_INPUT_COPY.kbStepsTitle)} ({steps.length}/{MAX_KEYBINDING_STEPS})
                </span>
                <div className="flex-1" />
                {recordButton}
                <Button variant="ghost" size="xs" disabled={steps.length === 0} onClick={onClearSteps}>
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
                          onClick={() => onSelectStep(selectedStepIdx === idx ? null : idx)}
                        >
                          <span className="term-kb-step-chip-label">{formatted}</span>
                        </button>
                      </Fragment>
                    )
                  })
                )}
              </div>

              {selectedStepIdx !== null && selectedStep ? (
                <Stack gap="xs">
                  <div className="term-kb-step-bar">
                    <span
                      className="mono term-kb-step-bar-label"
                      title={
                        selectedStep.kind === 'text' && selectedStep.value.length > 20
                          ? `#${selectedStepIdx + 1} · ${selectedStep.value}`
                          : `#${selectedStepIdx + 1} · ${formatKeybindingStep(selectedStep)}`
                      }
                    >
                      #{selectedStepIdx + 1} · {formatKeybindingStep(selectedStep)}
                    </span>
                    <div className="flex-row-sm shrink-0">
                      <IconButton
                        variant="ghost"
                        size="xs"
                        icon="arrow-left"
                        label={t(TERMINAL_INPUT_COPY.kbMoveLeft)}
                        disabled={selectedStepIdx === 0}
                        onClick={() => onMoveSelectedStep(-1)}
                      />
                      <IconButton
                        variant="ghost"
                        size="xs"
                        icon="arrow-right"
                        label={t(TERMINAL_INPUT_COPY.kbMoveRight)}
                        disabled={selectedStepIdx === steps.length - 1}
                        onClick={() => onMoveSelectedStep(1)}
                      />
                      <IconButton
                        variant="ghost"
                        size="xs"
                        icon="trash-2"
                        label={t(TERMINAL_INPUT_COPY.kbDelete)}
                        onClick={onDeleteSelectedStep}
                      />
                    </div>
                  </div>
                  {selectedStep.kind === 'text' ||
                  selectedStep.kind === 'delay' ||
                  selectedStep.kind === 'raw' ? (
                    <Input
                      size="sm"
                      mono
                      aria-label={t(TERMINAL_INPUT_COPY.kbStepEditValue)}
                      value={
                        selectedStep.kind === 'delay'
                          ? String(getStepDelayMs(selectedStep))
                          : selectedStep.value
                      }
                      onChange={(e) => onUpdateSelectedStepValue(e.target.value)}
                    />
                  ) : null}
                </Stack>
              ) : null}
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
                      onClick={() => onAppendSteps([{ kind: 'key', value: item.key }])}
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
                      onClick={() => onAppendSteps([{ kind: 'key', value: fnKey }])}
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
                        onClick={() => onAppendSteps([{ kind: 'key', value: `${modPrefix}${ch}` }])}
                      >
                        {modPrefix === 'C-' ? `^${ch.toUpperCase()}` : `M-${ch}`}
                      </button>
                    ))}
                  </div>
                </Stack>
              ) : (
                <Stack gap="sm">
                  <Field label={t(TERMINAL_INPUT_COPY.kbTextInput)}>
                    <div className="flex-row-sm flex-wrap">
                      <div className="flex-1 min-w-0">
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
                          onAppendSteps([{ kind: 'text', value: textDraft }])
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
                          onAppendSteps([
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
                    <div className="flex-row-sm flex-wrap">
                      {DELAY_PRESETS_MS.map((ms) => (
                        <Button
                          key={ms}
                          variant="secondary"
                          size="xs"
                          onClick={() =>
                            onAppendSteps([{ kind: 'delay', value: String(ms), delayMs: ms }])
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
                          onAppendSteps([{ kind: 'delay', value: String(ms), delayMs: ms }])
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
                      <div className="flex-row-sm flex-wrap">
                        <div className="flex-1 min-w-0">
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
                            onAppendSteps([{ kind: 'raw', value: rawDraft.trim() }])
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

      <Field label={t(TERMINAL_INPUT_COPY.kbLabelField)} required>
        <Input
          size="md"
          value={labelTouched ? label : effectiveLabel}
          placeholder={t(TERMINAL_INPUT_COPY.kbLabelPlaceholder)}
          data-testid="terminal-kb-label-input"
          onChange={(e) => onLabelChange(e.target.value)}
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
                onClick={() => onIconChange(iconName)}
              />
            )
          })}
        </div>
      </Field>

      <Card variant="subtle">
        <Stack gap="sm">
          <div className="flex-between">
            <span>{t(TERMINAL_INPUT_COPY.kbPinToMobileKeybar)}</span>
            <Switch
              checked={pinToMobileBar}
              onChange={onPinToMobileBarChange}
              aria-label={t(TERMINAL_INPUT_COPY.kbPinToMobileKeybar)}
            />
          </div>
          <div className="flex-between">
            <span>{t(TERMINAL_INPUT_COPY.kbShowInDesktop)}</span>
            <Switch
              checked={showInDesktop}
              onChange={onShowInDesktopChange}
              aria-label={t(TERMINAL_INPUT_COPY.kbShowInDesktop)}
            />
          </div>
        </Stack>
      </Card>

      <Field label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)} htmlFor={false}>
        <Stack gap="xs">
          {processChipCandidates.length > 0 ? (
            <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)}>
              {processChipCandidates.map((item) => (
                <ToggleChip
                  key={item.id}
                  mono
                  selected={processes.includes(item.id)}
                  data-testid={`terminal-kb-process-chip-${item.id}`}
                  onClick={() => onToggleProcess(item.id)}
                >
                  {item.label}
                </ToggleChip>
              ))}
            </ToggleChipGroup>
          ) : null}
          <div className="term-process-custom-row">
            <Input
              size="sm"
              mono
              value={customProcessDraft}
              placeholder={t(TERMINAL_INPUT_COPY.kbProcessCustomPlaceholder)}
              aria-label={t(TERMINAL_INPUT_COPY.kbProcessCustomPlaceholder)}
              data-testid="terminal-kb-process-custom-input"
              onChange={(e) => setCustomProcessDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleCommitCustomProcess()
                }
              }}
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={parseProcessScopesInput(customProcessDraft).length === 0}
              data-testid="terminal-kb-process-custom-add"
              onClick={handleCommitCustomProcess}
            >
              {t(TERMINAL_INPUT_COPY.kbProcessCustomAdd)}
            </Button>
          </div>
          {processes.length === 0 ? (
            <HelperText>{t(TERMINAL_INPUT_COPY.kbPresetScopeAll)}</HelperText>
          ) : null}
        </Stack>
      </Field>
    </Stack>
  )
}

// ---------------------------------------------------------------------------
// MobileKeybarEditor
// ---------------------------------------------------------------------------

export interface MobileKeybarEditorProps {
  draftIds: readonly string[]
  keybindings: readonly TerminalKeybinding[]
  selectedKeybarId: string | null
  onSelectKeybarId: (next: string | null) => void
  onToggleItem: (id: string) => void
  onMoveItem: (from: number, to: number) => void
  onCreatePinnedMacro: () => void
}

export function MobileKeybarEditor({
  draftIds,
  keybindings,
  selectedKeybarId,
  onSelectKeybarId,
  onToggleItem,
  onMoveItem,
  onCreatePinnedMacro,
}: MobileKeybarEditorProps): ReactNode {
  const t = usePluginTranslator()
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null)
  const trayRef = useRef<HTMLDivElement | null>(null)
  const ptrRef = useRef<{ from: number; over: number; x: number; y: number; moved: boolean } | null>(
    null,
  )

  const activeSet = new Set(draftIds)
  const selectedIdx = selectedKeybarId !== null ? draftIds.indexOf(selectedKeybarId) : -1
  const selectedResolved =
    selectedKeybarId !== null ? resolveMobileToolbarItem(selectedKeybarId, keybindings) : null

  const handleDragStart = (index: number, e: DragEvent<HTMLButtonElement>): void => {
    setDragIdx(index)
    try {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', String(index))
    } catch {
      /* ignore */
    }
  }

  const handleDrop = (targetIndex: number, e: DragEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    if (dragIdx !== null && dragIdx !== targetIndex) onMoveItem(dragIdx, targetIndex)
    setDragIdx(null)
    setDragOverIdx(null)
  }

  const handleCapPointerDown = (index: number, e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (e.pointerType === 'mouse') return
    ptrRef.current = { from: index, over: index, x: e.clientX, y: e.clientY, moved: false }
  }

  const handleCapPointerMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const ptr = ptrRef.current
    if (!ptr || !trayRef.current) return
    if (!ptr.moved) {
      if (Math.abs(e.clientX - ptr.x) < 8 && Math.abs(e.clientY - ptr.y) < 8) return
      ptr.moved = true
      setDragIdx(ptr.from)
      setDragOverIdx(ptr.from)
      trySetPointerCapture(e.currentTarget, e.pointerId)
    }
    const caps = trayRef.current.querySelectorAll<HTMLElement>('[data-keybar-preview-index]')
    for (const cap of caps) {
      const rect = cap.getBoundingClientRect()
      if (
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom
      ) {
        const parsed = Number(cap.getAttribute('data-keybar-preview-index'))
        if (Number.isInteger(parsed) && ptr.over !== parsed) {
          ptr.over = parsed
          setDragOverIdx(parsed)
        }
        break
      }
    }
  }

  const handleCapPointerEnd = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const ptr = ptrRef.current
    ptrRef.current = null
    tryReleasePointerCapture(e.currentTarget, e.pointerId)
    setDragIdx(null)
    setDragOverIdx(null)
    if (ptr && ptr.moved && ptr.from !== ptr.over) onMoveItem(ptr.from, ptr.over)
  }

  return (
    <Stack gap="md">
      <Card variant="subtle">
        <Stack gap="sm">
          <div className="flex-row-sm flex-wrap">
            <strong>
              {t(TERMINAL_INPUT_COPY.toolbarActiveSection)} ({draftIds.length})
            </strong>
            <span className="text-muted">{t(TERMINAL_INPUT_COPY.toolbarActiveHint)}</span>
          </div>

          {draftIds.length === 0 ? (
            <EmptyState compact icon="sliders" title={t(TERMINAL_INPUT_COPY.toolbarActiveEmpty)} />
          ) : (
            <div
              ref={trayRef}
              className="term-keybar-preview-tray"
              data-testid="terminal-keybar-preview-tray"
            >
              {draftIds.map((id, index) => {
                const resolved = resolveMobileToolbarItem(id, keybindings)
                const humanLabel = getToolbarItemLocalizedLabel(id, resolved, t)
                const isSelected = selectedKeybarId === id
                const isPanelToggle = Boolean(resolved?.specialAction)
                const isIconCap =
                  isPanelToggle || (resolved?.displayMode === 'icon' && resolved.icon !== undefined)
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
                    className={`term-keybar-preview-cap${isPanelToggle ? ' term-keybar-preview-cap--panel' : ''}${isSelected ? ' term-keybar-preview-cap--selected' : ''}${dragOverIdx === index ? ' term-toolbar-mgr-drag--over' : ''}`}
                    onDragStart={(e) => handleDragStart(index, e)}
                    onDragOver={(e) => {
                      e.preventDefault()
                      if (dragOverIdx !== index) setDragOverIdx(index)
                    }}
                    onDrop={(e) => handleDrop(index, e)}
                    onDragEnd={() => {
                      setDragIdx(null)
                      setDragOverIdx(null)
                    }}
                    onKeyDown={(e) => {
                      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return
                      const delta = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
                      if (delta === 0) return
                      const target = index + delta
                      if (target < 0 || target >= draftIds.length) return
                      e.preventDefault()
                      onMoveItem(index, target)
                      const refocus = (): void => {
                        trayRef.current
                          ?.querySelector<HTMLElement>(`[data-testid="terminal-keybar-preview-item-${id}"]`)
                          ?.focus()
                      }
                      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refocus)
                      else setTimeout(refocus, 0)
                    }}
                    onPointerDown={(e) => handleCapPointerDown(index, e)}
                    onPointerMove={handleCapPointerMove}
                    onPointerUp={handleCapPointerEnd}
                    onPointerCancel={handleCapPointerEnd}
                    onClick={() => onSelectKeybarId(isSelected ? null : id)}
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

          {selectedIdx >= 0 && selectedKeybarId !== null ? (
            <div className="term-kb-step-bar" data-testid="terminal-keybar-selected-bar">
              <span className="term-kb-step-bar-label">
                {t(TERMINAL_INPUT_COPY.toolbarSelectedLabel)}{' '}
                <strong>{getToolbarItemLocalizedLabel(selectedKeybarId, selectedResolved, t)}</strong>
              </span>
              <div className="flex-row-sm shrink-0">
                <IconButton
                  variant="secondary"
                  size="xs"
                  icon="arrow-left"
                  label={t(TERMINAL_INPUT_COPY.kbMoveLeft)}
                  disabled={selectedIdx === 0}
                  onClick={() => onMoveItem(selectedIdx, selectedIdx - 1)}
                />
                <IconButton
                  variant="secondary"
                  size="xs"
                  icon="arrow-right"
                  label={t(TERMINAL_INPUT_COPY.kbMoveRight)}
                  disabled={selectedIdx === draftIds.length - 1}
                  onClick={() => onMoveItem(selectedIdx, selectedIdx + 1)}
                />
                <Button variant="ghost" size="xs" icon="x" onClick={() => onToggleItem(selectedKeybarId)}>
                  {t(TERMINAL_INPUT_COPY.toolbarRemove)}
                </Button>
              </div>
            </div>
          ) : null}
        </Stack>
      </Card>

      <Card variant="subtle">
        <Stack gap="sm">
          <strong>{t(TERMINAL_INPUT_COPY.toolbarToolModGroup)}</strong>
          <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.toolbarToolModGroup)}>
            {TOOL_MOD_ITEMS.map((item) => {
              const resolved = resolveMobileToolbarItem(item.id, keybindings)
              return (
                <ToggleChip
                  key={item.id}
                  icon={item.icon}
                  selected={activeSet.has(item.id)}
                  onClick={() => onToggleItem(item.id)}
                >
                  {getToolbarItemLocalizedLabel(item.id, resolved, t)}
                </ToggleChip>
              )
            })}
          </ToggleChipGroup>
        </Stack>
      </Card>

      <Card variant="subtle">
        <Stack gap="sm">
          <strong>{t(TERMINAL_INPUT_COPY.toolbarBuiltinGroup)}</strong>
          <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.toolbarBuiltinGroup)}>
            {TERMINAL_KEY_ITEMS.map((item) => {
              const resolved = resolveMobileToolbarItem(item.id, keybindings)
              return (
                <ToggleChip
                  key={item.id}
                  mono
                  selected={activeSet.has(item.id)}
                  title={getToolbarItemLocalizedLabel(item.id, resolved, t)}
                  onClick={() => onToggleItem(item.id)}
                >
                  {item.label}
                </ToggleChip>
              )
            })}
          </ToggleChipGroup>
        </Stack>
      </Card>

      <Card variant="subtle">
        <Stack gap="sm">
          <div className="flex-row-sm flex-wrap">
            <strong>{t(TERMINAL_INPUT_COPY.toolbarMacroGroup)}</strong>
            <div className="flex-1" />
            <Button
              variant="inline"
              size="xs"
              icon="plus"
              data-testid="terminal-toolbar-new-macro-btn"
              onClick={onCreatePinnedMacro}
            >
              {t(TERMINAL_INPUT_COPY.kbNewButton)}
            </Button>
          </div>
          {keybindings.length === 0 ? (
            <span className="text-muted">{t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}</span>
          ) : (
            <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.toolbarMacroGroup)}>
              {keybindings.map((kb) => {
                const toolbarId = `kb:${kb.id}`
                return (
                  <ToggleChip
                    key={toolbarId}
                    icon={resolveShortcutIcon(kb.icon)}
                    selected={activeSet.has(toolbarId)}
                    title={kb.label}
                    onClick={() => onToggleItem(toolbarId)}
                  >
                    {kb.label}
                  </ToggleChip>
                )
              })}
            </ToggleChipGroup>
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
