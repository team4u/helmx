/**
 * Non-focus-stealing `/` slash-command menu for `<MarkdownEditor />` (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { CompletionPopoverShell, type CompletionPopoverAnchor } from './CompletionPopoverShell.js'
import { Kbd } from './InlineTags.js'
import { PopoverHeader, PopoverItem } from './Popover.js'
import type { usePopoverOptions } from './roving-nav.js'
import { MARKDOWN_EDITOR_COPY, type MarkdownSlashCommandSpec } from './markdown-editor/config.js'

export function MarkdownSlashMenu({ open, query, items, nav, anchor, inputRef, onClose }: {
  open: boolean
  query: string
  items: ReadonlyArray<MarkdownSlashCommandSpec>
  nav: ReturnType<typeof usePopoverOptions>
  anchor: CompletionPopoverAnchor
  inputRef: { current: HTMLElement | null }
  onClose: () => void
}): ReactNode {
  const t = useUiTranslator()
  if (!open || !items.length) return null
  const trimmedQuery = query.trim()
  // Unfiltered results are always blocks (including host commands), then callouts.
  const split = trimmedQuery ? -1 : items.findIndex(item => item.group === 'callouts')
  const renderRow = (item: MarkdownSlashCommandSpec, index: number): ReactNode => {
    const desc = item.description !== undefined ? t(item.description) : undefined
    return (
      <PopoverItem
        key={item.id}
        {...nav.option(index)}
        icon={item.icon}
        trailing={desc !== undefined ? <span className="helmx-completion-item-hint">{desc}</span> : undefined}
      >
        <span className="popover-item-label">{t(item.label)}</span>
      </PopoverItem>
    )
  }

  return (
    <CompletionPopoverShell
      open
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
        {split > 0 ? [0, split].map(start => {
          const end = start === 0 ? split : items.length
          const label = t(start === 0 ? MARKDOWN_EDITOR_COPY.slashGroupBlocks : MARKDOWN_EDITOR_COPY.slashGroupCallouts)
          return (
            <div key={items[start]!.group} className="helmx-completion-group" role="group" aria-label={label}>
              <div className="helmx-completion-group-header" role="presentation">{label}</div>
              {items.slice(start, end).map((item, index) => renderRow(item, start + index))}
            </div>
          )
        }) : items.map(renderRow)}
      </div>
    </CompletionPopoverShell>
  )
}
