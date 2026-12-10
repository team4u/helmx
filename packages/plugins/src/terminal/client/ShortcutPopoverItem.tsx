/**
 * Shared PopoverItem renderer for terminal shortcut macros, used by both
 * `DesktopShortcutPopover` and `SendBox` `/` shortcut completion so both surfaces
 * render identical icons, summaries, Kbd caps, and SendBox badges.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import { Badge, HelmxIcon, Kbd, PopoverItem } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_INPUT_COPY,
  formatKeybindingStepsSummary,
  isCompactShortcutKbd,
  isShortcutSummaryRedundant,
  resolveShortcutIcon,
  type TerminalKeybinding,
} from './keybindings.ts'

export interface ShortcutPopoverItemProps {
  binding: TerminalKeybinding
  active: boolean
  disabled?: boolean
  running?: boolean
  optionRole?: boolean
  showProcessBadges?: boolean
  itemRef?: (node: HTMLElement | null) => void
  onSelect: (binding: TerminalKeybinding) => void
  onHover?: () => void
}

export function ShortcutPopoverItem({
  binding,
  active,
  disabled = false,
  running = false,
  optionRole = false,
  showProcessBadges = false,
  itemRef,
  onSelect,
  onHover,
}: ShortcutPopoverItemProps): ReactNode {
  const t = usePluginTranslator()
  const summary = formatKeybindingStepsSummary(binding.steps)
  const redundant = isShortcutSummaryRedundant(binding.label, summary)
  const compactKbd = !redundant && isCompactShortcutKbd(binding.steps, summary)
  const processLabel =
    showProcessBadges && binding.processes && binding.processes.length > 0
      ? binding.processes.slice(0, 2).join(', ')
      : undefined

  return (
    <PopoverItem
      ref={itemRef}
      role={optionRole ? 'option' : undefined}
      aria-selected={optionRole ? active : undefined}
      disabled={disabled}
      active={running || active}
      title={redundant ? binding.label : `${binding.label} — ${summary}`}
      icon={
        running ? (
          <HelmxIcon name="loader" size={14} className="term-shortcut-running-spin" />
        ) : (
          resolveShortcutIcon(binding.icon)
        )
      }
      meta={!compactKbd && !redundant ? summary : undefined}
      trailing={
        running ? (
          <Badge tone="accent">{t(TERMINAL_INPUT_COPY.runningMacro)}</Badge>
        ) : processLabel || binding.target === 'sendbox' || compactKbd ? (
          <div className="flex-row-sm shrink-0">
            {processLabel ? (
              <Badge tone="neutral" className="mono">
                {processLabel}
              </Badge>
            ) : null}
            {binding.target === 'sendbox' ? (
              <Badge tone="neutral">{t(TERMINAL_INPUT_COPY.kbInsertIntoSendBoxBadge)}</Badge>
            ) : compactKbd ? (
              <Kbd size="sm">{summary}</Kbd>
            ) : null}
          </div>
        ) : undefined
      }
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onHover}
      onClick={() => onSelect(binding)}
    >
      {binding.label}
    </PopoverItem>
  )
}
