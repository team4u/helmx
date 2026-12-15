/**
 * Shared UI primitives for terminal shortcuts (`ProcessScopeChips`, `KeybindingChipList`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { MouseEvent, ReactNode } from 'react'
import { HelmxIcon, ToggleChip, ToggleChipGroup } from '@helmx/ui'
import {
  formatKeybindingStepsSummary, isShortcutSummaryRedundant, resolveShortcutIcon, type TerminalKeybinding,
} from './keybindings.ts'

const preventMouse = (e: MouseEvent): void => e.preventDefault()

export interface ProcessScopeExtraChip {
  id: string; label: string; selected: boolean; testId: string; onSelect: () => void
}
export interface ProcessScopeChipsProps {
  ariaLabel: string; processes: readonly string[]; isProcessSelected: (proc: string) => boolean
  onSelectProcess: (proc: string) => void; processTestIdPrefix: string
  leading?: readonly ProcessScopeExtraChip[]; trailing?: readonly ProcessScopeExtraChip[]
  size?: 'xs' | 'sm'; wrapperClassName?: string; wrapperTestId?: string; preventMouseDown?: boolean
}

export function ProcessScopeChips({
  ariaLabel, processes, isProcessSelected, onSelectProcess, processTestIdPrefix,
  leading, trailing, size, wrapperClassName, wrapperTestId, preventMouseDown = false,
}: ProcessScopeChipsProps): ReactNode {
  const chips: Array<ProcessScopeExtraChip & { mono?: boolean }> = [
    ...(leading ?? []),
    ...processes.map((proc) => ({
      id: `proc:${proc}`, label: proc, mono: true, selected: isProcessSelected(proc),
      testId: `${processTestIdPrefix}${proc}`, onSelect: () => onSelectProcess(proc),
    })),
    ...(trailing ?? []),
  ]
  const group = (
    <ToggleChipGroup label={ariaLabel}>
      {chips.map((c) => (
        <ToggleChip key={c.id} size={size} mono={c.mono} selected={c.selected} data-testid={c.testId} onClick={c.onSelect}>
          {c.label}
        </ToggleChip>
      ))}
    </ToggleChipGroup>
  )
  if (!wrapperClassName && !wrapperTestId) return group
  return (
    <div className={wrapperClassName} data-testid={wrapperTestId} onMouseDown={preventMouseDown ? preventMouse : undefined}>
      {group}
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
export interface KeybindingChipListProps {
  variant: 'popover' | 'strip'; sections?: readonly KeybindingChipSection[]
  matched?: readonly TerminalKeybinding[]; common?: readonly TerminalKeybinding[]
  emptyLabel?: string; runningId: string | null; disabled?: boolean; activeIndex?: number
  getItemRef?: (index: number) => (node: HTMLElement | null) => void
  onHoverIndex?: (index: number, event?: MouseEvent<HTMLButtonElement>) => void; onSelect: (kb: TerminalKeybinding) => void
}

export function KeybindingChipList({
  variant, sections, matched = [], common = [], emptyLabel,
  runningId, disabled = false, activeIndex = -1, getItemRef, onHoverIndex, onSelect,
}: KeybindingChipListProps): ReactNode {
  if (variant === 'strip') {
    const renderStrip = (kb: TerminalKeybinding): ReactNode => {
      const running = runningId === kb.id
      return (
        <button
          key={kb.id} type="button" disabled={disabled} title={buildChipTitle(kb, false)}
          className={`term-desktop-macro-chip${running ? ' term-desktop-macro-chip--running' : ''}`}
          data-testid={`terminal-macro-strip-item-${kb.id}`} onMouseDown={preventMouse} onClick={() => onSelect(kb)}
        >
          <HelmxIcon name={running ? 'loader' : resolveShortcutIcon(kb.icon)} size={12} className={running ? 'term-shortcut-running-spin' : undefined} />
          <span>{kb.label}</span>
        </button>
      )
    }
    return (
      <div className="term-desktop-macro-strip-chips">
        {matched.length === 0 && common.length === 0 ? (
          <span className="term-desktop-macro-strip-empty">{emptyLabel}</span>
        ) : (
          <>
            {matched.map(renderStrip)}
            {matched.length > 0 && common.length > 0 ? <span className="term-desktop-macro-divider" aria-hidden="true" /> : null}
            {common.map(renderStrip)}
          </>
        )}
      </div>
    )
  }

  const renderPopover = (kb: TerminalKeybinding, idx: number, showBadges = false): ReactNode => {
    const running = runningId === kb.id, active = activeIndex === idx
    return (
      <button
        key={kb.id} ref={getItemRef?.(idx)} type="button" disabled={disabled} title={buildChipTitle(kb, showBadges)}
        className={`term-shortcut-popover-chip${running ? ' term-shortcut-popover-chip--running' : ''}${active ? ' term-shortcut-popover-chip--active' : ''}`}
        data-testid={`terminal-shortcut-popover-item-${kb.id}`} data-active={active ? 'true' : undefined}
        onMouseDown={preventMouse} onMouseEnter={onHoverIndex ? (e) => onHoverIndex(idx, e) : undefined} onClick={() => onSelect(kb)}
      >
        {running ? <HelmxIcon name="loader" size={12} className="term-shortcut-running-spin shrink-0" /> : null}
        <span className="truncate">{kb.label}</span>
      </button>
    )
  }

  const nonEmpty = (sections ?? []).filter((s) => s.items.length > 0)
  if (nonEmpty.length === 1 && !nonEmpty[0]!.label && nonEmpty[0]!.gridTestId) {
    const only = nonEmpty[0]!
    return (
      <div className="term-shortcut-popover-list">
        <div className="term-shortcut-popover-grid" data-testid={only.gridTestId}>
          {only.items.map((kb, i) => renderPopover(kb, only.offset + i, only.showProcessBadges))}
        </div>
      </div>
    )
  }
  return (
    <div className="term-shortcut-popover-list">
      {nonEmpty.map((s) => (
        <div key={s.key} className="term-shortcut-popover-section">
          {s.label ? <div className="term-shortcut-section-label">{s.label}</div> : null}
          <div className="term-shortcut-popover-grid">
            {s.items.map((kb, i) => renderPopover(kb, s.offset + i, s.showProcessBadges))}
          </div>
        </div>
      ))}
    </div>
  )
}
