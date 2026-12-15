/**
 * Non-focus-stealing `/` slash-command block inserter for `<MarkdownEditor />` (Fast Refresh compliant).
 */
import { useCallback, useMemo, type ReactNode } from 'react'
import type { LocalizedText } from '@helmx/protocol/browser'
import { uiCopy } from '../ui-copy.js'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import { CompletionPopoverShell, type CompletionPopoverAnchor } from './CompletionPopoverShell.js'
import { Kbd } from './InlineTags.js'
import { PopoverHeader, PopoverItem } from './Popover.js'
import type { ListHoverPointerEvent } from './roving-nav.js'
import {
  MARKDOWN_EDITOR_COPY,
  type MarkdownSlashCommandGroup,
  type MarkdownSlashCommandSpec,
} from './markdown-editor/config.js'

export interface MarkdownSlashMenuProps {
  open: boolean
  query: string
  items: ReadonlyArray<MarkdownSlashCommandSpec>
  activeIndex: number
  anchor: CompletionPopoverAnchor | null
  inputRef?: { current: HTMLElement | null }
  onActiveIndexChange: (index: number, event?: ListHoverPointerEvent) => void
  getItemRef: (index: number) => (node: HTMLElement | null) => void
  onPickCommand: (item: MarkdownSlashCommandSpec) => void
  onClose?: () => void
}

interface SlashMenuSection {
  readonly group: MarkdownSlashCommandGroup
  readonly items: Array<{ readonly item: MarkdownSlashCommandSpec; readonly index: number }>
}

export function MarkdownSlashMenu({
  open, query, items, activeIndex, anchor, inputRef,
  onActiveIndexChange, getItemRef, onPickCommand, onClose,
}: MarkdownSlashMenuProps): ReactNode {
  const locale = useUiLocale()
  const t = useCallback((entry: LocalizedText) => resolveLocalizedText(entry, locale), [locale])
  const trimmedQuery = query.trim()

  const sections = useMemo<ReadonlyArray<SlashMenuSection>>(() => {
    if (trimmedQuery !== '') return []
    const out: SlashMenuSection[] = []
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!
      const prev = out[out.length - 1]
      if (prev !== undefined && prev.group === item.group) prev.items.push({ item, index })
      else out.push({ group: item.group, items: [{ item, index }] })
    }
    return out
  }, [items, trimmedQuery])

  const renderRow = (item: MarkdownSlashCommandSpec, index: number): ReactNode => {
    const isActive = activeIndex === index
    const desc = item.descKey !== undefined ? t(MARKDOWN_EDITOR_COPY[item.descKey]) : undefined
    return (
      <PopoverItem
        key={item.id}
        ref={getItemRef(index)}
        role="option"
        aria-selected={isActive}
        active={isActive}
        icon={item.icon}
        trailing={desc !== undefined ? <span className="helmx-completion-item-hint">{desc}</span> : undefined}
        onMouseEnter={(e) => onActiveIndexChange(index, e)}
        onClick={() => onPickCommand(item)}
      >
        <span className="popover-item-label">{t(MARKDOWN_EDITOR_COPY[item.labelKey])}</span>
      </PopoverItem>
    )
  }

  return (
    <CompletionPopoverShell
      open={open && items.length > 0}
      anchor={anchor}
      inputRef={inputRef}
      side="bottom"
      align="start"
      sideOffset={6}
      ariaLabel={t(MARKDOWN_EDITOR_COPY.slashMenuAria)}
      className="helmx-md-slash-menu"
      contentProps={{ 'data-md-slash-menu': 'true' }}
      onClose={onClose}
    >
      <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t(uiCopy.completionNavHint)}</Kbd>}>
        <span className="helmx-completion-header-title">
          <span>{t(MARKDOWN_EDITOR_COPY.slashMenuTitle)}</span>
          {trimmedQuery !== '' ? <span className="helmx-completion-query mono">/{trimmedQuery}</span> : null}
        </span>
      </PopoverHeader>
      <div className="helmx-completion-list" role="listbox" tabIndex={-1} aria-label={t(MARKDOWN_EDITOR_COPY.slashMenuAria)}>
        {trimmedQuery === '' && sections.length > 1
          ? sections.map((section) => {
              const groupLabel = t(section.group === 'blocks' ? MARKDOWN_EDITOR_COPY.slashGroupBlocks : MARKDOWN_EDITOR_COPY.slashGroupCallouts)
              return (
                <div key={section.group} className="helmx-completion-group" role="group" aria-label={groupLabel}>
                  <div className="helmx-completion-group-header" role="presentation">{groupLabel}</div>
                  {section.items.map(({ item, index }) => renderRow(item, index))}
                </div>
              )
            })
          : items.map((item, index) => renderRow(item, index))}
      </div>
    </CompletionPopoverShell>
  )
}
