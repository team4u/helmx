/**
 * Extracted views for `TerminalShortcutsDrawer` (`MacroListView`, `MacroEditorForm`, `MobileKeybarEditor`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import { Fragment, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Button, Card, EmptyState, Field, HelmxIcon, HelperText, IconButton, Input, Kbd,
  List, ListRow, SearchBox, SegmentedControl, Stack, Switch, TemplateSlotBuilderPopover,
  Textarea, ToggleChip, ToggleChipGroup, isImeComposingEvent, type HelmxIconName,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { TerminalPreset } from './types.ts'
import {
  BUILTIN_MOBILE_TOOLBAR_ITEMS, CHORD_BASE_KEY_OPTIONS, KEYBINDING_QUICK_TEMPLATES, MAX_KEYBINDING_STEPS,
  SHORTCUT_ICON_OPTIONS, TERMINAL_INPUT_COPY, TERMINAL_TEMPLATE_SLOT_FORMATS, clampDelayMs,
  formatKeybindingStep, formatKeybindingStepsSummary, formatMacroChordLabel, getStepDelayMs,
  getToolbarItemLocalizedLabel, isCompactShortcutKbd, isShortcutSummaryRedundant, normalizeProcessScope,
  parseProcessScopesInput, resolveMobileToolbarItem, resolveShortcutIcon,
  type KeybindingQuickTemplate, type MacroChordDraft, type MacroCommandDispatchMode,
  type MacroCommandDraft, type MacroEditorMode, type TerminalKeybinding, type TerminalKeybindingStep,
} from './keybindings.ts'
import { useReorderableList } from './shortcut-reorder.ts'
import { ProcessScopeChips } from './shortcut-shared.tsx'

const NAV_PICKER_KEYS = 'Enter:Enter Escape:Esc Tab:Tab BTab:Shift+Tab BSpace:BS Up:↑ Down:↓ Left:← Right:→ Home:Home End:End PageUp:PgUp PageDown:PgDn'
  .split(' ').map((pair) => { const [key, label] = pair.split(':'); return { value: key!, label: label! } })
const FN_PICKER_KEYS = Array.from({ length: 12 }, (_, i) => ({ value: `F${i + 1}`, label: `F${i + 1}` }))
const ALPHA_LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('')
const DELAY_PRESETS_MS = [40, 100, 200, 500] as const
const TOOL_MOD_ITEMS = BUILTIN_MOBILE_TOOLBAR_ITEMS.filter((i) => i.category !== 'key')
const TERMINAL_KEY_ITEMS = BUILTIN_MOBILE_TOOLBAR_ITEMS.filter((i) => i.category === 'key')
type PickerTabId = 'nav' | 'fn' | 'mod' | 'text'

function SubtleCard({ gap = 'sm', children }: { gap?: 'sm' | 'md'; children: ReactNode }): ReactNode {
  return <Card variant="subtle"><Stack gap={gap}>{children}</Stack></Card>
}

// --- MacroListView ---
export interface MacroListViewProps {
  bindings: readonly TerminalKeybinding[]; filteredList: readonly { kb: TerminalKeybinding; originalIndex: number }[]
  listSearch: string; onListSearchChange: (next: string) => void
  availableProcesses?: readonly string[]; processFilter?: string; onProcessFilterChange?: (next: string) => void
  mobileBarSet: ReadonlySet<string>; saving: boolean
  onCreate: () => void; onEdit: (kb: TerminalKeybinding) => void; onDelete: (kb: TerminalKeybinding) => void; onReorder: (from: number, to: number) => void
}
function resolveMacroFocusEl(root: HTMLElement, kbId: string, kind: 'handle' | 'up' | 'down'): HTMLElement | null {
  const attr = kind === 'handle' ? 'data-macro-handle-id' : kind === 'up' ? 'data-macro-move-up-id' : 'data-macro-move-down-id'
  const pref = root.querySelector<HTMLElement>(`[${attr}="${kbId}"]`)
  if (pref && !(pref as HTMLButtonElement).disabled) return pref
  return root.querySelector<HTMLElement>(
    `[data-macro-handle-id="${kbId}"], [data-macro-move-up-id="${kbId}"]:not([disabled]), [data-macro-move-down-id="${kbId}"]:not([disabled])`,
  )
}
export function MacroListView({
  bindings, filteredList, listSearch, onListSearchChange, availableProcesses = [],
  processFilter = 'all', onProcessFilterChange, mobileBarSet, saving, onCreate, onEdit, onDelete, onReorder,
}: MacroListViewProps): ReactNode {
  const t = usePluginTranslator()
  const reorderEnabled = listSearch.trim() === '' && processFilter === 'all' && !saving
  const reorder = useReorderableList({
    axis: 'vertical', itemAttr: 'data-macro-row-index', count: bindings.length, enabled: reorderEnabled, pointerMode: 'handle', onReorder,
  })
  if (bindings.length === 0) {
    return <EmptyState compact icon="zap" title={t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)} action={<Button variant="primary" size="sm" icon="plus" onClick={onCreate}>{t(TERMINAL_INPUT_COPY.kbNewButton)}</Button>} />
  }
  return (
    <Stack gap="sm">
      <SearchBox surface="subtle" size="sm" value={listSearch} onChange={onListSearchChange} placeholder={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)} ariaLabel={t(TERMINAL_INPUT_COPY.searchShortcutsPlaceholder)} />
      {availableProcesses.length > 0 && onProcessFilterChange ? (
        <ProcessScopeChips
          ariaLabel={t(TERMINAL_INPUT_COPY.kbPresetScopeField)} size="xs" wrapperClassName="term-process-scope-bar" wrapperTestId="terminal-kb-process-filter"
          processes={availableProcesses} isProcessSelected={(p) => processFilter === p} onSelectProcess={onProcessFilterChange} processTestIdPrefix="terminal-kb-filter-"
          leading={[
            { id: 'all', label: t(TERMINAL_INPUT_COPY.kbFilterAll), selected: processFilter === 'all', testId: 'terminal-kb-filter-all', onSelect: () => onProcessFilterChange('all') },
            { id: 'common', label: t(TERMINAL_INPUT_COPY.kbFilterCommon), selected: processFilter === 'common', testId: 'terminal-kb-filter-common', onSelect: () => onProcessFilterChange('common') },
          ]}
        />
      ) : null}
      {filteredList.length === 0 ? <EmptyState compact icon="search" title={t(TERMINAL_INPUT_COPY.shortcutDeckNoMatch)} /> : (
        <div ref={reorder.containerRef}>
          <List label={t(TERMINAL_INPUT_COPY.kbManagerTitle)}>
            {filteredList.map(({ kb, originalIndex }) => {
              const summary = formatKeybindingStepsSummary(kb.steps), redundant = isShortcutSummaryRedundant(kb.label, summary)
              const compactKbd = !redundant && isCompactShortcutKbd(kb.steps, summary), pinnedOnBar = mobileBarSet.has(`kb:${kb.id}`), procs = kb.processes ?? []
              return (
                <div
                  key={kb.id} data-macro-row-index={originalIndex}
                  className={`term-toolbar-mgr-drag term-macro-drag-item${reorder.dragOverIdx === originalIndex ? ' term-toolbar-mgr-drag--over' : ''}`}
                  {...reorder.getDragProps<HTMLDivElement>(originalIndex)}
                >
                  {reorderEnabled ? (
                    <button
                      type="button" className="term-toolbar-drag-handle term-macro-drag-handle" data-macro-handle-id={kb.id}
                      aria-label={t(TERMINAL_INPUT_COPY.toolbarActiveHint)}
                      onKeyDown={(e) => reorder.handleReorderKeyDown(originalIndex, e, (root) => resolveMacroFocusEl(root, kb.id, 'handle'))}
                      {...reorder.getPointerProps(originalIndex)}
                    >
                      <HelmxIcon name="grip-vertical" size={13} />
                    </button>
                  ) : null}
                  <ListRow
                    className="term-macro-drag-row" leading={<HelmxIcon name={resolveShortcutIcon(kb.icon)} size={14} />} title={kb.label}
                    meta={compactKbd ? <Kbd size="sm">{summary}</Kbd> : !redundant ? <span className="term-kb-summary mono" title={summary}>{summary}</span> : undefined}
                    trailing={
                      pinnedOnBar || kb.target === 'sendbox' || procs.length > 0 ? (
                        <div className="flex-row-sm shrink-0 flex-wrap">
                          {procs.slice(0, 2).map((proc) => <Badge key={proc} tone="neutral" className="mono">{proc}</Badge>)}
                          {procs.length > 2 ? <Badge tone="neutral" className="mono">+{procs.length - 2}</Badge> : null}
                          {pinnedOnBar ? <Badge tone="accent">{t(TERMINAL_INPUT_COPY.kbOnMobileBarBadge)}</Badge> : null}
                          {kb.target === 'sendbox' ? <Badge tone="neutral">{t(TERMINAL_INPUT_COPY.kbInsertIntoSendBoxBadge)}</Badge> : null}
                        </div>
                      ) : undefined
                    }
                    onSelect={() => onEdit(kb)}
                    actions={
                      <>
                        {reorderEnabled ? (
                          <>
                            <IconButton variant="ghost" size="xs" icon="arrow-up" label={t(TERMINAL_INPUT_COPY.kbMoveUp)} disabled={saving || originalIndex === 0} data-macro-move-up-id={kb.id} data-testid={`terminal-kb-move-up-${kb.id}`} onClick={() => reorder.moveAndFocus(originalIndex, -1, (r) => resolveMacroFocusEl(r, kb.id, 'up'))} />
                            <IconButton variant="ghost" size="xs" icon="arrow-down" label={t(TERMINAL_INPUT_COPY.kbMoveDown)} disabled={saving || originalIndex === bindings.length - 1} data-macro-move-down-id={kb.id} data-testid={`terminal-kb-move-down-${kb.id}`} onClick={() => reorder.moveAndFocus(originalIndex, 1, (r) => resolveMacroFocusEl(r, kb.id, 'down'))} />
                          </>
                        ) : null}
                        <IconButton variant="ghost" size="xs" icon="trash-2" label={t(TERMINAL_INPUT_COPY.kbDelete)} disabled={saving} onClick={() => onDelete(kb)} />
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

// --- MacroEditorForm ---
export interface MacroEditorFormProps {
  isEditingExisting: boolean; isCoarsePointer: boolean; editorMode: MacroEditorMode
  commandDraft: MacroCommandDraft; chordDraft: MacroChordDraft; steps: readonly TerminalKeybindingStep[]
  selectedStepIdx: number | null; label: string; effectiveLabel: string; labelTouched: boolean
  icon: HelmxIconName; showInDesktop: boolean; pinToMobileBar: boolean
  processes: readonly string[]; knownProcesses?: readonly string[]; presets?: readonly TerminalPreset[]; recording: boolean
  onBack: () => void; onApplyTemplate: (tpl: KeybindingQuickTemplate) => void; onModeChange: (mode: MacroEditorMode) => void
  onCommandDraftChange: (updater: (prev: MacroCommandDraft) => MacroCommandDraft) => void
  onChordDraftChange: (updater: (prev: MacroChordDraft) => MacroChordDraft) => void
  onToggleRecording: () => void; onClearSteps: () => void; onSelectStep: (idx: number | null) => void
  onMoveSelectedStep: (delta: -1 | 1) => void; onDeleteSelectedStep: () => void
  onUpdateSelectedStepValue: (next: string) => void; onAppendSteps: (items: readonly TerminalKeybindingStep[]) => void
  onLabelChange: (next: string) => void; onIconChange: (next: HelmxIconName) => void
  onPinToMobileBarChange: (next: boolean) => void; onShowInDesktopChange: (next: boolean) => void
  onToggleProcess: (processName: string) => void; onAddProcesses: (processNames: readonly string[]) => void
}

export function MacroEditorForm(p: MacroEditorFormProps): ReactNode {
  const t = usePluginTranslator()
  const [pickerTab, setPickerTab] = useState<PickerTabId>('nav')
  const [modPrefix, setModPrefix] = useState<'C-' | 'M-'>('C-')
  const [textDraft, setTextDraft] = useState('')
  const [delayDraft, setDelayDraft] = useState('40')
  const [rawDraft, setRawDraft] = useState('')
  const [customProcessDraft, setCustomProcessDraft] = useState('')
  const [showRawBuilder, setShowRawBuilder] = useState(() => p.steps.some((s) => s.kind === 'raw'))
  const [slotBuilderOpen, setSlotBuilderOpen] = useState(false)
  const commandTextareaRef = useRef<HTMLTextAreaElement | null>(null)

  const commitCustomProcess = (): void => {
    const parsed = parseProcessScopesInput(customProcessDraft)
    if (parsed.length > 0) { p.onAddProcesses(parsed); setCustomProcessDraft('') }
  }
  const processCandidates = Array.from(new Set(
    [...(p.presets ?? []).map((x) => x.id), ...(p.knownProcesses ?? []), ...p.processes].map((id) => normalizeProcessScope(id)).filter(Boolean),
  ))
  const insertSlotToken = (token: string): void => {
    const el = commandTextareaRef.current
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      const [start, end] = [el.selectionStart, el.selectionEnd], nextCursor = start + token.length
      p.onCommandDraftChange((prev) => ({ ...prev, text: `${prev.text.slice(0, start)}${token}${prev.text.slice(end)}` }))
      setTimeout(() => { if (el.isConnected) { el.focus(); try { el.setSelectionRange(nextCursor, nextCursor) } catch { /* ignore */ } } }, 0)
      return
    }
    p.onCommandDraftChange((prev) => ({ ...prev, text: `${prev.text}${token}` }))
  }

  const recordBtn = !p.isCoarsePointer ? (
    <Button variant={p.recording ? 'primary' : 'secondary'} size="xs" icon="key" aria-pressed={p.recording} onClick={p.onToggleRecording}>
      {t(p.recording ? TERMINAL_INPUT_COPY.kbRecordListening : TERMINAL_INPUT_COPY.kbRecordStart)}
    </Button>
  ) : null
  const selectedStep = p.selectedStepIdx !== null ? p.steps[p.selectedStepIdx] : undefined
  const pickerKeys = pickerTab === 'nav' ? NAV_PICKER_KEYS : pickerTab === 'fn' ? FN_PICKER_KEYS
    : ALPHA_LETTERS.map((ch) => ({ value: `${modPrefix}${ch}`, label: modPrefix === 'C-' ? `^${ch.toUpperCase()}` : `M-${ch}` }))

  return (
    <Stack gap="md">
      <div className="flex-row-sm">
        <Button variant="inline" size="xs" icon="chevron-left" data-testid="terminal-kb-back-btn" onClick={p.onBack}>{t(TERMINAL_INPUT_COPY.kbBackToList)}</Button>
      </div>

      {!p.isEditingExisting ? (
        <SubtleCard>
          <span className="text-muted">{t(TERMINAL_INPUT_COPY.kbQuickTemplates)}</span>
          <div className="flex-row-sm flex-wrap">
            {KEYBINDING_QUICK_TEMPLATES.map((tpl) => (
              <Button key={tpl.id} variant="secondary" size="xs" icon={tpl.icon} onClick={() => p.onApplyTemplate(tpl)}>{tpl.label}</Button>
            ))}
          </div>
        </SubtleCard>
      ) : null}

      <Field label={t(TERMINAL_INPUT_COPY.kbModeField)} htmlFor={false}>
        <SegmentedControl<MacroEditorMode>
          size="sm" value={p.editorMode} onValueChange={p.onModeChange}
          items={[
            { value: 'command', label: t(TERMINAL_INPUT_COPY.kbModeCommand) },
            { value: 'chord', label: t(TERMINAL_INPUT_COPY.kbModeChord) },
            { value: 'sequence', label: t(TERMINAL_INPUT_COPY.kbModeSequence) },
          ]}
        />
      </Field>

      {p.editorMode === 'command' ? (
        <SubtleCard gap="md">
          <Field label={t(TERMINAL_INPUT_COPY.kbTextInput)} required>
            <Stack gap="xs">
              {p.commandDraft.dispatch === 'sendbox' ? (
                <div className="flex-row-sm flex-wrap">
                  <TemplateSlotBuilderPopover open={slotBuilderOpen} onOpenChange={setSlotBuilderOpen} showTriggerButton allowedFormats={TERMINAL_TEMPLATE_SLOT_FORMATS} onInsertToken={insertSlotToken} onCancelFocusEditor={() => commandTextareaRef.current?.focus()} />
                </div>
              ) : null}
              <Textarea ref={commandTextareaRef} mono rows={p.commandDraft.dispatch === 'sendbox' ? 4 : 2} value={p.commandDraft.text} placeholder={t(TERMINAL_INPUT_COPY.kbCommandPlaceholder)} data-testid="terminal-kb-command-input" onChange={(e) => p.onCommandDraftChange((prev) => ({ ...prev, text: e.target.value }))} />
              {p.commandDraft.dispatch === 'sendbox' ? <HelperText>{t(TERMINAL_INPUT_COPY.kbSlotHelperHint)}</HelperText> : null}
            </Stack>
          </Field>
          <Field label={t(TERMINAL_INPUT_COPY.kbTargetField)} htmlFor={false}>
            <SegmentedControl<MacroCommandDispatchMode>
              size="sm" value={p.commandDraft.dispatch} onValueChange={(dispatch) => p.onCommandDraftChange((prev) => ({ ...prev, dispatch }))}
              items={[
                { value: 'execute', label: t(TERMINAL_INPUT_COPY.kbDispatchExecute) },
                { value: 'insert', label: t(TERMINAL_INPUT_COPY.kbDispatchInsert) },
                { value: 'sendbox', label: t(TERMINAL_INPUT_COPY.kbDispatchSendBox) },
              ]}
            />
          </Field>
        </SubtleCard>
      ) : p.editorMode === 'chord' ? (
        <SubtleCard>
          <div className="flex-row-sm flex-wrap">
            <strong>{t(TERMINAL_INPUT_COPY.kbChordModifiersLabel)}</strong>
            <div className="flex-1" />
            {formatMacroChordLabel(p.chordDraft) !== '' ? <Kbd size="md">{formatMacroChordLabel(p.chordDraft)}</Kbd> : null}
            {recordBtn}
          </div>
          <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbChordModifiersLabel)}>
            {(['ctrl', 'alt', 'shift'] as const).map((mod) => (
              <ToggleChip key={mod} mono selected={p.chordDraft[mod]} onClick={() => p.onChordDraftChange((prev) => ({ ...prev, [mod]: !prev[mod] }))}>
                {mod[0]!.toUpperCase() + mod.slice(1)}
              </ToggleChip>
            ))}
          </ToggleChipGroup>
          <Field label={t(TERMINAL_INPUT_COPY.kbChordKeyLabel)} htmlFor={false}>
            <Stack gap="xs">
              <Input size="sm" mono value={p.chordDraft.key.length === 1 ? p.chordDraft.key : ''} placeholder={t(TERMINAL_INPUT_COPY.kbChordCharPlaceholder)} data-testid="terminal-kb-chord-char" onChange={(e) => p.onChordDraftChange((prev) => ({ ...prev, key: e.target.value.slice(-1) }))} />
              <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbChordKeyLabel)}>
                {CHORD_BASE_KEY_OPTIONS.map((o) => (
                  <ToggleChip key={o.key} mono selected={p.chordDraft.key === o.key} onClick={() => p.onChordDraftChange((prev) => ({ ...prev, key: o.key }))}>{o.label}</ToggleChip>
                ))}
              </ToggleChipGroup>
            </Stack>
          </Field>
        </SubtleCard>
      ) : (
        <>
          <SubtleCard>
            <div className="flex-row-sm flex-wrap">
              <span>{t(TERMINAL_INPUT_COPY.kbStepsTitle)} ({p.steps.length}/{MAX_KEYBINDING_STEPS})</span>
              <div className="flex-1" />
              {recordBtn}
              <Button variant="ghost" size="xs" disabled={p.steps.length === 0} onClick={p.onClearSteps}>{t(TERMINAL_INPUT_COPY.kbClearSteps)}</Button>
            </div>
            <div className="term-kb-timeline" data-testid="terminal-kb-timeline">
              {p.steps.length === 0 ? <span className="text-muted">{t(TERMINAL_INPUT_COPY.kbStepsEmpty)}</span> : p.steps.map((step, idx) => {
                const formatted = formatKeybindingStep(step)
                return (
                  <Fragment key={`${idx}-${step.kind}-${step.value}`}>
                    {idx > 0 ? <span className="term-kb-step-arrow" aria-hidden="true">→</span> : null}
                    <button
                      type="button" aria-pressed={p.selectedStepIdx === idx}
                      title={step.kind === 'text' && step.value.length > 20 ? step.value : formatted}
                      className={`term-kb-step-chip${p.selectedStepIdx === idx ? ' term-kb-step-chip--selected' : ''}${step.kind === 'delay' ? ' term-kb-step-chip--delay' : ''}`}
                      onClick={() => p.onSelectStep(p.selectedStepIdx === idx ? null : idx)}
                    >
                      <span className="term-kb-step-chip-label">{formatted}</span>
                    </button>
                  </Fragment>
                )
              })}
            </div>
            {p.selectedStepIdx !== null && selectedStep ? (
              <Stack gap="xs">
                <div className="term-kb-step-bar">
                  <span className="mono term-kb-step-bar-label" title={`#${p.selectedStepIdx + 1} · ${selectedStep.kind === 'text' && selectedStep.value.length > 20 ? selectedStep.value : formatKeybindingStep(selectedStep)}`}>
                    #{p.selectedStepIdx + 1} · {formatKeybindingStep(selectedStep)}
                  </span>
                  <div className="flex-row-sm shrink-0">
                    <IconButton variant="ghost" size="xs" icon="arrow-left" label={t(TERMINAL_INPUT_COPY.kbMoveLeft)} disabled={p.selectedStepIdx === 0} onClick={() => p.onMoveSelectedStep(-1)} />
                    <IconButton variant="ghost" size="xs" icon="arrow-right" label={t(TERMINAL_INPUT_COPY.kbMoveRight)} disabled={p.selectedStepIdx === p.steps.length - 1} onClick={() => p.onMoveSelectedStep(1)} />
                    <IconButton variant="ghost" size="xs" icon="trash-2" label={t(TERMINAL_INPUT_COPY.kbDelete)} onClick={p.onDeleteSelectedStep} />
                  </div>
                </div>
                {selectedStep.kind !== 'key' ? (
                  <Input size="sm" mono aria-label={t(TERMINAL_INPUT_COPY.kbStepEditValue)} value={selectedStep.kind === 'delay' ? String(getStepDelayMs(selectedStep)) : selectedStep.value} onChange={(e) => p.onUpdateSelectedStepValue(e.target.value)} />
                ) : null}
              </Stack>
            ) : null}
          </SubtleCard>

          <SubtleCard>
            <SegmentedControl<PickerTabId>
              size="sm" value={pickerTab} onValueChange={setPickerTab}
              items={[
                { value: 'nav', label: t(TERMINAL_INPUT_COPY.kbTabNav) }, { value: 'mod', label: t(TERMINAL_INPUT_COPY.kbTabMod) },
                { value: 'fn', label: t(TERMINAL_INPUT_COPY.kbTabFn) }, { value: 'text', label: t(TERMINAL_INPUT_COPY.kbTabAdvanced) },
              ]}
            />
            {pickerTab !== 'text' ? (
              <Stack gap="sm">
                {pickerTab === 'mod' ? <SegmentedControl<'C-' | 'M-'> size="sm" value={modPrefix} onValueChange={setModPrefix} items={[{ value: 'C-', label: 'Ctrl (C-)' }, { value: 'M-', label: 'Alt (M-)' }]} /> : null}
                <div className="term-kb-key-grid">
                  {pickerKeys.map((item) => (
                    <button key={item.value} type="button" className="term-kb-picker-key" onClick={() => p.onAppendSteps([{ kind: 'key', value: item.value }])}>{item.label}</button>
                  ))}
                </div>
              </Stack>
            ) : (
              <Stack gap="sm">
                <Field label={t(TERMINAL_INPUT_COPY.kbTextInput)}>
                  <div className="flex-row-sm flex-wrap">
                    <div className="flex-1 min-w-0"><Input size="sm" mono value={textDraft} placeholder={t(TERMINAL_INPUT_COPY.kbTextPlaceholder)} onChange={(e) => setTextDraft(e.target.value)} /></div>
                    <Button variant="secondary" size="sm" disabled={textDraft === ''} onClick={() => { p.onAppendSteps([{ kind: 'text', value: textDraft }]); setTextDraft('') }}>{t(TERMINAL_INPUT_COPY.kbAddText)}</Button>
                    <Button variant="secondary" size="sm" disabled={textDraft === ''} onClick={() => { p.onAppendSteps([{ kind: 'text', value: textDraft }, { kind: 'delay', value: '40', delayMs: 40 }, { kind: 'key', value: 'Enter' }]); setTextDraft('') }}>{t(TERMINAL_INPUT_COPY.kbAddTextEnter)}</Button>
                  </div>
                </Field>
                <Field label={t(TERMINAL_INPUT_COPY.kbDelayLabel)}>
                  <div className="flex-row-sm flex-wrap">
                    {DELAY_PRESETS_MS.map((ms) => <Button key={ms} variant="secondary" size="xs" onClick={() => p.onAppendSteps([{ kind: 'delay', value: String(ms), delayMs: ms }])}>{ms}ms</Button>)}
                    <Input size="sm" mono value={delayDraft} onChange={(e) => setDelayDraft(e.target.value)} />
                    <Button variant="secondary" size="sm" onClick={() => { const ms = clampDelayMs(delayDraft); p.onAppendSteps([{ kind: 'delay', value: String(ms), delayMs: ms }]) }}>{t(TERMINAL_INPUT_COPY.kbAddDelay)}</Button>
                  </div>
                </Field>
                <div>
                  <Button variant="inline" size="xs" icon={showRawBuilder ? 'chevron-down' : 'chevron-right'} onClick={() => setShowRawBuilder((prev) => !prev)}>{t(TERMINAL_INPUT_COPY.kbAdvancedRawToggle)}</Button>
                </div>
                {showRawBuilder ? (
                  <Field label={t(TERMINAL_INPUT_COPY.kbRawLabel)}>
                    <div className="flex-row-sm flex-wrap">
                      <div className="flex-1 min-w-0"><Input size="sm" mono value={rawDraft} placeholder={t(TERMINAL_INPUT_COPY.kbRawPlaceholder)} onChange={(e) => setRawDraft(e.target.value)} /></div>
                      <Button variant="secondary" size="sm" disabled={rawDraft.trim() === ''} onClick={() => { p.onAppendSteps([{ kind: 'raw', value: rawDraft.trim() }]); setRawDraft('') }}>{t(TERMINAL_INPUT_COPY.kbAddRaw)}</Button>
                    </div>
                  </Field>
                ) : null}
              </Stack>
            )}
          </SubtleCard>
        </>
      )}

      <Field label={t(TERMINAL_INPUT_COPY.kbLabelField)} required>
        <Input size="md" value={p.labelTouched ? p.label : p.effectiveLabel} placeholder={t(TERMINAL_INPUT_COPY.kbLabelPlaceholder)} data-testid="terminal-kb-label-input" onChange={(e) => p.onLabelChange(e.target.value)} />
      </Field>

      <Field label={t(TERMINAL_INPUT_COPY.kbIconField)} htmlFor={false}>
        <div className="term-kb-icon-picker" role="radiogroup" aria-label={t(TERMINAL_INPUT_COPY.kbIconField)}>
          {SHORTCUT_ICON_OPTIONS.map((name) => (
            <IconButton key={name} variant={p.icon === name ? 'secondary' : 'ghost'} size="sm" icon={name} active={p.icon === name} aria-pressed={p.icon === name} label={name} onClick={() => p.onIconChange(name)} />
          ))}
        </div>
      </Field>

      <SubtleCard>
        {([[t(TERMINAL_INPUT_COPY.kbPinToMobileKeybar), p.pinToMobileBar, p.onPinToMobileBarChange], [t(TERMINAL_INPUT_COPY.kbShowInDesktop), p.showInDesktop, p.onShowInDesktopChange]] as const).map(([lbl, checked, onChange]) => (
          <div key={lbl} className="flex-between"><span>{lbl}</span><Switch checked={checked} onChange={onChange} aria-label={lbl} /></div>
        ))}
      </SubtleCard>

      <Field label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)} htmlFor={false}>
        <Stack gap="xs">
          {processCandidates.length > 0 ? (
            <ProcessScopeChips ariaLabel={t(TERMINAL_INPUT_COPY.kbPresetScopeField)} processes={processCandidates} isProcessSelected={(id) => p.processes.includes(id)} onSelectProcess={p.onToggleProcess} processTestIdPrefix="terminal-kb-process-chip-" />
          ) : null}
          <div className="term-process-custom-row">
            <Input
              size="sm" mono value={customProcessDraft} placeholder={t(TERMINAL_INPUT_COPY.kbProcessCustomPlaceholder)}
              aria-label={t(TERMINAL_INPUT_COPY.kbProcessCustomPlaceholder)} data-testid="terminal-kb-process-custom-input"
              onChange={(e) => setCustomProcessDraft(e.target.value)}
              onKeyDown={(e) => { if (!isImeComposingEvent(e) && e.key === 'Enter') { e.preventDefault(); commitCustomProcess() } }}
            />
            <Button variant="secondary" size="sm" disabled={parseProcessScopesInput(customProcessDraft).length === 0} data-testid="terminal-kb-process-custom-add" onClick={commitCustomProcess}>{t(TERMINAL_INPUT_COPY.kbProcessCustomAdd)}</Button>
          </div>
          {p.processes.length === 0 ? <HelperText>{t(TERMINAL_INPUT_COPY.kbPresetScopeAll)}</HelperText> : null}
        </Stack>
      </Field>
    </Stack>
  )
}

// --- MobileKeybarEditor ---
export interface MobileKeybarEditorProps {
  draftIds: readonly string[]; keybindings: readonly TerminalKeybinding[]; selectedKeybarId: string | null
  onSelectKeybarId: (next: string | null) => void; onToggleItem: (id: string) => void
  onMoveItem: (from: number, to: number) => void; onCreatePinnedMacro: () => void
}
export function MobileKeybarEditor({
  draftIds, keybindings, selectedKeybarId, onSelectKeybarId, onToggleItem, onMoveItem, onCreatePinnedMacro,
}: MobileKeybarEditorProps): ReactNode {
  const t = usePluginTranslator()
  const reorder = useReorderableList({ axis: 'grid', itemAttr: 'data-keybar-preview-index', count: draftIds.length, pointerMode: 'touch-threshold', onReorder: onMoveItem })
  const activeSet = new Set(draftIds), selectedIdx = selectedKeybarId !== null ? draftIds.indexOf(selectedKeybarId) : -1
  const selectedResolved = selectedKeybarId !== null ? resolveMobileToolbarItem(selectedKeybarId, keybindings) : null

  return (
    <Stack gap="md">
      <SubtleCard>
        <div className="flex-row-sm flex-wrap">
          <strong>{t(TERMINAL_INPUT_COPY.toolbarActiveSection)} ({draftIds.length})</strong>
          <span className="text-muted">{t(TERMINAL_INPUT_COPY.toolbarActiveHint)}</span>
        </div>
        {draftIds.length === 0 ? <EmptyState compact icon="sliders" title={t(TERMINAL_INPUT_COPY.toolbarActiveEmpty)} /> : (
          <div ref={reorder.containerRef} className="term-keybar-preview-tray" data-testid="terminal-keybar-preview-tray">
            {draftIds.map((id, index) => {
              const resolved = resolveMobileToolbarItem(id, keybindings), humanLabel = getToolbarItemLocalizedLabel(id, resolved, t)
              const isSelected = selectedKeybarId === id, isPanel = Boolean(resolved?.specialAction)
              const isIconCap = isPanel || (resolved?.displayMode === 'icon' && resolved.icon !== undefined)
              return (
                <button
                  key={id} type="button" aria-pressed={isSelected} aria-label={humanLabel} title={humanLabel}
                  data-keybar-preview-index={index} data-testid={`terminal-keybar-preview-item-${id}`}
                  className={`term-keybar-preview-cap${isPanel ? ' term-keybar-preview-cap--panel' : ''}${isSelected ? ' term-keybar-preview-cap--selected' : ''}${reorder.dragOverIdx === index ? ' term-toolbar-mgr-drag--over' : ''}`}
                  onKeyDown={(e) => reorder.handleReorderKeyDown(index, e, (root) => root.querySelector<HTMLElement>(`[data-testid="terminal-keybar-preview-item-${id}"]`))}
                  onClick={() => onSelectKeybarId(isSelected ? null : id)}
                  {...reorder.getDragProps<HTMLButtonElement>(index)} {...reorder.getPointerProps(index)}
                >
                  {isIconCap && resolved?.icon ? <HelmxIcon name={resolved.icon} size={14} /> : <span>{resolved?.label ?? humanLabel}</span>}
                </button>
              )
            })}
          </div>
        )}
        {selectedIdx >= 0 && selectedKeybarId !== null ? (
          <div className="term-kb-step-bar" data-testid="terminal-keybar-selected-bar">
            <span className="term-kb-step-bar-label">{t(TERMINAL_INPUT_COPY.toolbarSelectedLabel)} <strong>{getToolbarItemLocalizedLabel(selectedKeybarId, selectedResolved, t)}</strong></span>
            <div className="flex-row-sm shrink-0">
              <IconButton variant="secondary" size="xs" icon="arrow-left" label={t(TERMINAL_INPUT_COPY.kbMoveLeft)} disabled={selectedIdx === 0} onClick={() => onMoveItem(selectedIdx, selectedIdx - 1)} />
              <IconButton variant="secondary" size="xs" icon="arrow-right" label={t(TERMINAL_INPUT_COPY.kbMoveRight)} disabled={selectedIdx === draftIds.length - 1} onClick={() => onMoveItem(selectedIdx, selectedIdx + 1)} />
              <Button variant="ghost" size="xs" icon="x" onClick={() => onToggleItem(selectedKeybarId)}>{t(TERMINAL_INPUT_COPY.toolbarRemove)}</Button>
            </div>
          </div>
        ) : null}
      </SubtleCard>

      {([[t(TERMINAL_INPUT_COPY.toolbarToolModGroup), TOOL_MOD_ITEMS, false], [t(TERMINAL_INPUT_COPY.toolbarBuiltinGroup), TERMINAL_KEY_ITEMS, true]] as const).map(([heading, items, isMono]) => (
        <SubtleCard key={heading}>
          <strong>{heading}</strong>
          <ToggleChipGroup label={heading}>
            {items.map((item) => {
              const human = getToolbarItemLocalizedLabel(item.id, resolveMobileToolbarItem(item.id, keybindings), t)
              return <ToggleChip key={item.id} mono={isMono} icon={isMono ? undefined : item.icon} selected={activeSet.has(item.id)} title={isMono ? human : undefined} onClick={() => onToggleItem(item.id)}>{isMono ? item.label : human}</ToggleChip>
            })}
          </ToggleChipGroup>
        </SubtleCard>
      ))}

      <SubtleCard>
        <div className="flex-row-sm flex-wrap">
          <strong>{t(TERMINAL_INPUT_COPY.toolbarMacroGroup)}</strong>
          <div className="flex-1" />
          <Button variant="inline" size="xs" icon="plus" data-testid="terminal-toolbar-new-macro-btn" onClick={onCreatePinnedMacro}>{t(TERMINAL_INPUT_COPY.kbNewButton)}</Button>
        </div>
        {keybindings.length === 0 ? <span className="text-muted">{t(TERMINAL_INPUT_COPY.shortcutDeckEmpty)}</span> : (
          <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.toolbarMacroGroup)}>
            {keybindings.map((kb) => {
              const tid = `kb:${kb.id}`
              return <ToggleChip key={tid} icon={resolveShortcutIcon(kb.icon)} selected={activeSet.has(tid)} title={kb.label} onClick={() => onToggleItem(tid)}>{kb.label}</ToggleChip>
            })}
          </ToggleChipGroup>
        )}
      </SubtleCard>
    </Stack>
  )
}
