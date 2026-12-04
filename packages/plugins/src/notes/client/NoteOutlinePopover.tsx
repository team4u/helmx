/**
 * Compact `28px` (`sm` tier) reading-mode Outline Popover button
 * (`NoteOutlinePopover`) matching `MarkdownOutlinePopover` grammar:
 *
 * - Keeps the reading paper surface pure and distraction-free (NO right-margin rail);
 * - Renders `null` when `headings.length < minHeadings` (default `2`);
 * - Trigger: `<Button variant="secondary" size="sm" icon="outline">` with
 *   `<span className="pane-action-label">` + `<Badge tone="neutral">` count;
 * - Popover: `<SearchBox size="sm" surface="subtle">` live heading filter,
 *   `useListKeyboardNav` (`ArrowUp` / `ArrowDown` / `Home` / `End` / `Enter` with
 *   IME guard), indented `H2` / `H3` / `H4` rows, active heading highlight, and
 *   smooth scroll-to-heading jump.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Badge,
  Button,
  EmptyState,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  SearchBox,
  resolveLocalizedText,
  useListKeyboardNav,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import type { MarkdownHeadingItem } from './toc.ts'

export interface NoteOutlinePopoverProps {
  headings: readonly MarkdownHeadingItem[]
  activeHeadingId?: string | null
  locale: HelmxLocale
  /** Minimum heading count required to render the trigger (defaults to `2`). */
  minHeadings?: number
  /** Optional scroll container holding rendered H2–H4 headings for smooth scroll. */
  containerRef?: RefObject<HTMLElement | null>
  /** Optional callback invoked when the user selects a heading. */
  onSelectHeading?: (heading: MarkdownHeadingItem) => void
  /** Popover horizontal alignment (defaults to `'end'`). */
  align?: 'start' | 'center' | 'end'
  /** Optional portal container for the Popover. */
  portalContainer?: HTMLElement | null
  className?: string
}

const OUTLINE_COPY = {
  triggerLabel: { en: 'Outline', 'zh-CN': '大纲' },
  accessibilityLabel: { en: 'Document outline', 'zh-CN': '文档大纲' },
  searchPlaceholder: { en: 'Filter headings...', 'zh-CN': '筛选标题...' },
  clearSearch: { en: 'Clear filter', 'zh-CN': '清除筛选' },
  entriesAria: { en: 'Outline headings', 'zh-CN': '大纲标题列表' },
  noMatches: { en: 'No matching headings', 'zh-CN': '没有匹配的标题' },
} as const satisfies Record<string, LocalizedText>

function formatTriggerTitle(count: number, locale: HelmxLocale): string {
  return locale === 'zh-CN' ? `大纲（${count} 个标题）` : `Outline (${count} headings)`
}

function normalizeDomHeadingText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function scrollHeadingIntoView(
  heading: MarkdownHeadingItem,
  headings: readonly MarkdownHeadingItem[],
  container: HTMLElement | null,
): void {
  if (typeof document === 'undefined') return
  const root: ParentNode = container ?? document

  const escapedId =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(heading.id)
      : heading.id.replace(/["\\]/g, '\\$&')
  const byId =
    root.querySelector<HTMLElement>(`[id="${escapedId}"]`) ??
    root.querySelector<HTMLElement>(`[data-heading-id="${escapedId}"]`)
  if (byId !== null) {
    byId.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    return
  }

  const targetNorm = normalizeDomHeadingText(heading.text)
  let occurrenceBefore = 0
  for (const item of headings) {
    if (item.id === heading.id) break
    if (item.level === heading.level && normalizeDomHeadingText(item.text) === targetNorm) {
      occurrenceBefore += 1
    }
  }

  const candidates = root.querySelectorAll<HTMLElement>(`h${heading.level}`)
  let seen = 0
  for (const el of candidates) {
    if (normalizeDomHeadingText(el.textContent ?? '') !== targetNorm) continue
    if (seen === occurrenceBefore) {
      el.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      return
    }
    seen += 1
  }
}

export function NoteOutlinePopover({
  headings,
  activeHeadingId = null,
  locale,
  minHeadings = 2,
  containerRef,
  onSelectHeading,
  align = 'end',
  portalContainer,
  className,
}: NoteOutlinePopoverProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const popoverContentRef = useRef<HTMLDivElement | null>(null)

  const normalizedQuery = query.trim().toLowerCase()
  const filteredHeadings = useMemo(() => {
    if (normalizedQuery === '') return headings
    return headings.filter((h) => h.text.toLowerCase().includes(normalizedQuery))
  }, [headings, normalizedQuery])

  const filteredRef = useRef(filteredHeadings)
  filteredRef.current = filteredHeadings

  const handleSelect = (heading: MarkdownHeadingItem): void => {
    setOpen(false)
    setQuery('')
    onSelectHeading?.(heading)
    scrollHeadingIntoView(heading, headings, containerRef?.current ?? null)
  }

  const handleSelectRef = useRef(handleSelect)
  handleSelectRef.current = handleSelect

  const nav = useListKeyboardNav({
    count: filteredHeadings.length,
    initialIndex: filteredHeadings.length > 0 ? 0 : -1,
    enabled: open && filteredHeadings.length > 0,
    onSelect: (index) => {
      const target = filteredRef.current[index]
      if (target !== undefined) {
        handleSelectRef.current(target)
      }
    },
  })

  const setActiveIndex = nav.setActiveIndex
  useEffect(() => {
    if (!open) return
    if (filteredHeadings.length === 0) {
      setActiveIndex(-1)
      return
    }
    if (normalizedQuery === '' && activeHeadingId !== null) {
      const activeIdx = filteredHeadings.findIndex((item) => item.id === activeHeadingId)
      if (activeIdx >= 0) {
        setActiveIndex(activeIdx)
        return
      }
    }
    setActiveIndex(0)
  }, [open, normalizedQuery, activeHeadingId, filteredHeadings, setActiveIndex])

  if (headings.length < minHeadings) {
    return null
  }

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && query !== '') {
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
      searchInputRef.current?.focus()
      return
    }
    nav.onKeyDown(event)
  }

  const triggerClass = [
    'notes-outline-trigger',
    open ? 'is-open' : undefined,
    className,
  ]
    .filter((token): token is string => token !== undefined && token !== '')
    .join(' ')

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) setQuery('')
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          icon="outline"
          className={triggerClass}
          aria-label={t(OUTLINE_COPY.accessibilityLabel)}
          title={formatTriggerTitle(headings.length, locale)}
          data-notes-outline-trigger="true"
        >
          <span className="pane-action-label">{t(OUTLINE_COPY.triggerLabel)}</span>
          <Badge tone="neutral" className="tabular-nums">
            {headings.length}
          </Badge>
        </Button>
      </PopoverTrigger>
      <PopoverPortal container={portalContainer ?? undefined}>
        <PopoverContent
          ref={popoverContentRef}
          tabIndex={-1}
          portalled={false}
          align={align}
          sideOffset={6}
          className="notes-outline-popover"
          aria-label={t(OUTLINE_COPY.accessibilityLabel)}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            const isCoarseTouch =
              typeof window !== 'undefined' &&
              window.matchMedia?.('(hover: none) and (pointer: coarse)').matches === true
            if (isCoarseTouch) {
              popoverContentRef.current?.focus({ preventScroll: true })
            } else {
              searchInputRef.current?.focus()
            }
          }}
          onKeyDown={handleKeyDown}
        >
          <div className="notes-outline-header">
            <SearchBox
              size="sm"
              surface="subtle"
              className="notes-outline-search"
              inputRef={searchInputRef}
              value={query}
              onChange={setQuery}
              placeholder={t(OUTLINE_COPY.searchPlaceholder)}
              ariaLabel={t(OUTLINE_COPY.searchPlaceholder)}
              clearLabel={t(OUTLINE_COPY.clearSearch)}
              onCleared={() => searchInputRef.current?.focus()}
            />
          </div>

          <div
            className="notes-outline-list"
            role="listbox"
            aria-label={t(OUTLINE_COPY.entriesAria)}
          >
            {filteredHeadings.length === 0 ? (
              <div className="notes-outline-empty">
                <EmptyState compact title={t(OUTLINE_COPY.noMatches)} />
              </div>
            ) : (
              filteredHeadings.map((heading, index) => {
                const isSelected = index === nav.activeIndex
                const isActive = activeHeadingId !== null && heading.id === activeHeadingId
                const itemClass = [
                  'notes-outline-item',
                  isSelected ? 'is-selected' : undefined,
                  isActive ? 'is-current' : undefined,
                ]
                  .filter((token): token is string => token !== undefined)
                  .join(' ')

                return (
                  <button
                    key={heading.id}
                    ref={nav.getItemRef(index)}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    aria-current={isActive ? 'location' : undefined}
                    data-level={heading.level}
                    data-heading-id={heading.id}
                    className={itemClass}
                    title={heading.text}
                    onMouseEnter={() => nav.setActiveIndex(index)}
                    onClick={() => handleSelect(heading)}
                  >
                    <span className="notes-outline-level mono">{`H${heading.level}`}</span>
                    <span className="notes-outline-text">{heading.text}</span>
                  </button>
                )
              })
            )}
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}
