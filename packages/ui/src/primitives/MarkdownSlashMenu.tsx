/**
 * Lightweight non-focus-stealing `/` slash-command block inserter for `<MarkdownEditor />`
 * (`variant="document"` by default). Only exposes high-friction complex Markdown structures
 * (tables, GitHub Alert callouts, Mermaid diagrams, code blocks with language picker, and
 * attachment uploads); simple prefix syntax (`# `, `- `, `1. `, `> `, `---`, `[ ] `) stays
 * direct Markdown input.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useCallback, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import type { LocalizedText } from '@helmx/protocol/browser'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import { PopoverHeader, PopoverItem } from './Popover.js'
import { MARKDOWN_EDITOR_COPY, type MarkdownSlashCommandSpec } from './markdown-editor/config.js'

export interface MarkdownSlashMenuAnchorOffset {
  readonly top: number
  readonly left: number
}

export interface MarkdownSlashMenuProps {
  open: boolean
  query: string
  items: ReadonlyArray<MarkdownSlashCommandSpec>
  activeIndex: number
  anchorOffset?: MarkdownSlashMenuAnchorOffset | null
  onActiveIndexChange: (index: number) => void
  getItemRef: (index: number) => (node: HTMLElement | null) => void
  onPickCommand: (item: MarkdownSlashCommandSpec) => void
}

export function MarkdownSlashMenu({
  open,
  query,
  items,
  activeIndex,
  anchorOffset = null,
  onActiveIndexChange,
  getItemRef,
  onPickCommand,
}: MarkdownSlashMenuProps): ReactNode {
  const locale = useUiLocale()
  const t = useCallback((entry: LocalizedText) => resolveLocalizedText(entry, locale), [locale])

  const preventFocusSteal = useCallback((event: MouseEvent<HTMLElement>): void => {
    event.preventDefault()
  }, [])

  if (!open || items.length === 0) return null

  const style: CSSProperties | undefined =
    anchorOffset !== null
      ? { top: Math.max(4, Math.round(anchorOffset.top)), left: Math.max(8, Math.round(anchorOffset.left)) }
      : undefined

  return (
    <div
      className="helmx-md-slash-menu helmx-popover-content"
      data-md-slash-menu="true"
      role="listbox"
      tabIndex={-1}
      aria-label={t(MARKDOWN_EDITOR_COPY.slashMenuAria)}
      style={style}
      onMouseDown={preventFocusSteal}
    >
      <PopoverHeader
        title={t(MARKDOWN_EDITOR_COPY.slashMenuTitle)}
        subtitle={query !== '' ? `/${query}` : t(MARKDOWN_EDITOR_COPY.slashMenuHint)}
        divider
      />
      <div className="helmx-md-quickpick-list">
        {items.map((item, index) => {
          const isActive = activeIndex === index
          return (
            <PopoverItem
              key={item.id}
              ref={getItemRef(index)}
              role="option"
              aria-selected={isActive}
              active={isActive}
              icon={item.icon}
              meta={item.descKey !== undefined ? t(MARKDOWN_EDITOR_COPY[item.descKey]) : undefined}
              trailing={<span className="helmx-md-quickpick-token mono">{item.syntaxHint}</span>}
              onMouseEnter={() => onActiveIndexChange(index)}
              onClick={() => onPickCommand(item)}
            >
              {t(MARKDOWN_EDITOR_COPY[item.labelKey])}
            </PopoverItem>
          )
        })}
      </div>
    </div>
  )
}
