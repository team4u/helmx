/**
 * Shared UI primitives for terminal shortcuts (`ProcessScopeChips`, `KeybindingChipList`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { MouseEvent, ReactNode } from 'react'
import { usePluginTranslator } from '@helmx/plugin-client'
import { NO_FOCUS_EVENT_HANDLERS, preventFocusEvent } from './mobile-helpers.ts'
import { HelmxIcon, ToggleChip, ToggleChipGroup } from '@helmx/ui'
import {
  formatKeybindingStepsSummary, isShortcutSummaryRedundant, resolveShortcutIcon, TERMINAL_INPUT_COPY, type ResolvedTerminalProcessContext, type TerminalKeybinding,
} from './keybindings.ts'

const preventMouse = (e: MouseEvent): void => e.preventDefault()

interface ProcessChipsProps {
  processes: readonly string[]
  isProcessSelected: (proc: string) => boolean
  onSelectProcess: (proc: string) => void
  processTestIdPrefix: string
  size?: 'xs' | 'sm'
  leading?: ReactNode
  trailing?: ReactNode
}

export function ProcessScopeChips({ processes, isProcessSelected, onSelectProcess, processTestIdPrefix, size, leading, trailing }: ProcessChipsProps) {
  const t = usePluginTranslator()
  return (
    <ToggleChipGroup label={t(TERMINAL_INPUT_COPY.kbPresetScopeField)}>
      {leading}
      {processes.map((proc) => (
        <ToggleChip key={proc} size={size} mono selected={isProcessSelected(proc)} data-testid={`${processTestIdPrefix}${proc}`} onClick={() => onSelectProcess(proc)}>
          {proc}
        </ToggleChip>
      ))}
      {trailing}
    </ToggleChipGroup>
  )
}

export function ProcessSwitcher({ mobile, processes, context, showAll, setShowAll, onChange }: {
  mobile?: boolean; processes: readonly string[]; context?: ResolvedTerminalProcessContext
  showAll: boolean; setShowAll: (all: boolean) => void; onChange?: (proc: string | null) => void
}) {
  const t = usePluginTranslator()
  if (!processes.length) return null
  const prefix = mobile ? 'terminal-mobile-process-chip-' : 'terminal-process-chip-'
  const select = (proc: string | null) => { setShowAll(false); onChange?.(proc) }
  return (
    <div className={`term-process-scope-bar term-process-scope-bar--${mobile ? 'deck' : 'popover'}`}
      data-testid={mobile ? 'terminal-mobile-process-switcher' : 'terminal-desktop-process-switcher'} onMouseDown={mobile ? preventFocusEvent : preventMouse}>
      <ProcessScopeChips size="xs" processes={processes} processTestIdPrefix={prefix} onSelectProcess={select}
        isProcessSelected={(proc) => !showAll && context?.mode === 'manual' && context.effectiveProcess === proc}
        leading={<ToggleChip size="xs" selected={!showAll && context?.mode !== 'manual'} data-testid={`${prefix}auto`} onClick={() => select(null)}>
          {t(TERMINAL_INPUT_COPY.kbProcessAutoChip)}{context?.detectedProcess ? ` (${context.detectedProcess})` : ''}
        </ToggleChip>}
        trailing={<ToggleChip size="xs" selected={showAll} data-testid={`${prefix}all`} onClick={() => setShowAll(true)}>{t(TERMINAL_INPUT_COPY.kbProcessAllChip)}</ToggleChip>}
      />
    </div>
  )
}

function buildChipTitle(kb: TerminalKeybinding, showProcessBadges: boolean): string {
  const summary = formatKeybindingStepsSummary(kb.steps)
  const base = isShortcutSummaryRedundant(kb.label, summary) ? kb.label : `${kb.label} — ${summary}`
  const procHint = showProcessBadges && kb.processes?.length ? ` [${kb.processes.slice(0, 2).join(', ')}]` : ''
  return `${base}${procHint}`
}

export interface KeybindingChipSection {
  key: string; label?: string; items: readonly TerminalKeybinding[]; offset: number
  showProcessBadges?: boolean; gridTestId?: string
}
interface ChipActions {
  runningId: string | null
  disabled?: boolean
  onSelect: (kb: TerminalKeybinding) => void
}

type ChipListProps = ChipActions & (
  | { variant: 'strip'; matched: readonly TerminalKeybinding[]; common: readonly TerminalKeybinding[]; emptyLabel: string }
  | { variant: 'deck'; items: readonly TerminalKeybinding[] }
  | {
      variant: 'popover'; sections: readonly KeybindingChipSection[]; activeIndex: number
      getItemRef: (index: number) => (node: HTMLElement | null) => void
      onHoverIndex: (index: number, event?: MouseEvent<HTMLButtonElement>) => void
    }
)

const chips = {
  strip: { className: 'term-desktop-macro-chip', testId: 'terminal-macro-strip-item' },
  deck: { className: 'term-shortcut-deck-item', testId: 'terminal-shortcut-deck-item' },
  popover: { className: 'term-shortcut-popover-chip', testId: 'terminal-shortcut-popover-item' },
}

export function KeybindingChipList(props: ChipListProps): ReactNode {
  const { variant, runningId, disabled = false, onSelect } = props
  const { className, testId } = chips[variant]
  const renderChip = (kb: TerminalKeybinding, index: number, showBadges = false) => {
    const running = runningId === kb.id
    const active = props.variant === 'popover' && props.activeIndex === index
    const icon = running ? 'loader' : variant === 'strip' ? resolveShortcutIcon(kb.icon) : undefined
    return (
      <button key={kb.id} type="button" disabled={disabled} title={buildChipTitle(kb, showBadges)}
        className={`${className}${running ? ` ${className}--running` : ''}${active ? ` ${className}--active` : ''}`}
        data-testid={`${testId}-${kb.id}`} data-active={active ? 'true' : undefined}
        ref={props.variant === 'popover' ? props.getItemRef(index) : undefined}
        onMouseEnter={props.variant === 'popover' ? (e) => props.onHoverIndex(index, e) : undefined}
        {...(variant === 'deck' ? NO_FOCUS_EVENT_HANDLERS : { onMouseDown: preventMouse })} onClick={() => onSelect(kb)}>
        {icon ? <HelmxIcon name={icon} size={12} className={running ? `term-shortcut-running-spin${variant === 'strip' ? '' : ' shrink-0'}` : undefined} /> : null}
        <span className={variant === 'strip' ? undefined : 'truncate'}>{kb.label}</span>
      </button>
    )
  }
  const plainChip = (kb: TerminalKeybinding) => renderChip(kb, 0)
  if (props.variant === 'deck') {
    return <div className="term-shortcut-deck-grid" data-testid="terminal-shortcut-deck-grid">{props.items.map(plainChip)}</div>
  }
  if (props.variant === 'strip') {
    const { matched, common, emptyLabel } = props
    return (
      <div className="term-desktop-macro-strip-chips">
        {!matched.length && !common.length ? <span className="term-desktop-macro-strip-empty">{emptyLabel}</span> : null}
        {matched.map(plainChip)}
        {matched.length > 0 && common.length > 0 ? <span className="term-desktop-macro-divider" aria-hidden="true" /> : null}
        {common.map(plainChip)}
      </div>
    )
  }
  const sections = props.sections.filter((s) => s.items.length > 0)
  return (
    <div className="term-shortcut-popover-list">
      {sections.map((s) => {
        const grid = (
          <div className="term-shortcut-popover-grid" key={s.key} data-testid={sections.length === 1 && !s.label ? s.gridTestId : undefined}>
            {s.items.map((kb, i) => renderChip(kb, s.offset + i, s.showProcessBadges))}
          </div>
        )
        if (s.gridTestId && !s.label && sections.length === 1) return grid
        return (
          <div key={s.key} className="term-shortcut-popover-section">
            {s.label ? <div className="term-shortcut-section-label">{s.label}</div> : null}
            {grid}
          </div>
        )
      })}
    </div>
  )
}
