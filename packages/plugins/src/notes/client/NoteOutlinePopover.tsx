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
  HelmxIcon,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  SearchBox,
  resolveLocalizedText,
  useListKeyboardNav,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { slugifyHeadingText, type MarkdownHeadingItem } from './toc.ts'

export interface NoteOutlinePopoverProps {
  headings: readonly MarkdownHeadingItem[]
  activeHeadingId?: string | null
  /** Optional document title displayed as a "Scroll to Top" entry at the top of the outline. */
  documentTitle?: string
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
  scrollToTop: { en: 'Top', 'zh-CN': '回到顶部' },
  scrollToTopTitle: { en: 'Scroll to top', 'zh-CN': '回到顶部' },
} as const satisfies Record<string, LocalizedText>

const OUTLINE_POPOVER_SELECTOR = '.notes-outline-popover'
const RAW_RECORD_SELECTOR = '.notes-raw-record'
const PROSE_HOST_SELECTOR = '.notes-reader-prose-host'
const HEADING_SELECTOR = 'h2, h3, h4'
const SCROLL_TOP_PADDING_PX = 12
const ACTIVE_HEADING_THRESHOLD_PX = 64

function formatTriggerTitle(count: number, locale: HelmxLocale): string {
  return locale === 'zh-CN' ? `大纲（${count} 个标题）` : `Outline (${count} headings)`
}

function normalizeDomHeadingText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function isExcludedHeadingNode(el: HTMLElement): boolean {
  return (
    el.closest(OUTLINE_POPOVER_SELECTOR) !== null ||
    el.closest(RAW_RECORD_SELECTOR) !== null
  )
}

function getProseSearchRoot(container: HTMLElement | null): ParentNode {
  if (container !== null) {
    const proseHost = container.querySelector<HTMLElement>(PROSE_HOST_SELECTOR)
    if (proseHost !== null) return proseHost
    return container
  }
  return document
}

function collectProseHeadings(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(HEADING_SELECTOR)).filter(
    (el) => !isExcludedHeadingNode(el),
  )
}

function findHeadingElement(
  heading: MarkdownHeadingItem,
  headings: readonly MarkdownHeadingItem[],
  container: HTMLElement | null,
): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const root = getProseSearchRoot(container)

  const escapedId =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(heading.id)
      : heading.id.replace(/["\\]/g, '\\$&')

  // 1. Explicit DOM id or heading data-heading-id (never matching popover options or raw records)
  const byIdCandidates = root.querySelectorAll<HTMLElement>(
    `[id="${escapedId}"], h2[data-heading-id="${escapedId}"], h3[data-heading-id="${escapedId}"], h4[data-heading-id="${escapedId}"]`,
  )
  for (const candidate of byIdCandidates) {
    if (!isExcludedHeadingNode(candidate)) {
      return candidate
    }
  }

  const proseHeadings = collectProseHeadings(root)
  const tagName = `H${heading.level}`
  const sameLevelDom = proseHeadings.filter((el) => el.tagName === tagName)

  // 2. Exact (level, normalized text, occurrence index) match
  const targetNorm = normalizeDomHeadingText(heading.text)
  let exactOccurrenceBefore = 0
  for (const item of headings) {
    if (item.id === heading.id) break
    if (item.level === heading.level && normalizeDomHeadingText(item.text) === targetNorm) {
      exactOccurrenceBefore += 1
    }
  }
  let exactSeen = 0
  for (const el of sameLevelDom) {
    if (normalizeDomHeadingText(el.textContent ?? '') !== targetNorm) continue
    if (exactSeen === exactOccurrenceBefore) return el
    exactSeen += 1
  }

  // 3. Slug-normalized match (handles HTML entities, NFKC, minor inline-syntax differences)
  const targetSlug = slugifyHeadingText(heading.text)
  let slugOccurrenceBefore = 0
  for (const item of headings) {
    if (item.id === heading.id) break
    if (item.level === heading.level && slugifyHeadingText(item.text) === targetSlug) {
      slugOccurrenceBefore += 1
    }
  }
  let slugSeen = 0
  for (const el of sameLevelDom) {
    if (slugifyHeadingText(el.textContent ?? '') !== targetSlug) continue
    if (slugSeen === slugOccurrenceBefore) return el
    slugSeen += 1
  }

  // 4. Positional alignment fallback (handles headings with inline images whose DOM textContent is empty)
  const sameLevelItems = headings.filter((item) => item.level === heading.level)
  const levelIndex = sameLevelItems.findIndex((item) => item.id === heading.id)
  if (levelIndex >= 0 && sameLevelDom.length === sameLevelItems.length) {
    return sameLevelDom[levelIndex] ?? null
  }
  const overallIndex = headings.findIndex((item) => item.id === heading.id)
  if (overallIndex >= 0 && proseHeadings.length === headings.length) {
    return proseHeadings[overallIndex] ?? null
  }

  return null
}

function isDocumentScroller(el: HTMLElement): boolean {
  return (
    el === document.scrollingElement ||
    el === document.documentElement ||
    el === document.body
  )
}

function isVerticallyScrollable(el: HTMLElement, allowUnstyled = false): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false
  if (isDocumentScroller(el)) return true
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return true
  }
  const overflowY = window.getComputedStyle(el).overflowY
  if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
    return true
  }
  if (allowUnstyled && overflowY === '') {
    return true
  }
  return false
}

function findScrollableAncestor(
  start: HTMLElement | null,
  hintContainer: HTMLElement | null,
): HTMLElement | null {
  if (typeof document === 'undefined') return null
  let cursor: HTMLElement | null = start
  while (cursor !== null) {
    if (isVerticallyScrollable(cursor, cursor === hintContainer)) {
      return cursor
    }
    cursor = cursor.parentElement
  }
  if (hintContainer !== null && isVerticallyScrollable(hintContainer, true)) {
    return hintContainer
  }
  const scrollingEl = document.scrollingElement
  if (scrollingEl instanceof HTMLElement && isVerticallyScrollable(scrollingEl)) {
    return scrollingEl
  }
  return null
}

function resolveScrollBehavior(): ScrollBehavior {
  return typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    ? 'auto'
    : 'smooth'
}

function computeTargetScrollTop(target: HTMLElement, scroller: HTMLElement): number {
  const targetRect = target.getBoundingClientRect()
  const scrollerTop = isDocumentScroller(scroller) ? 0 : scroller.getBoundingClientRect().top
  const delta = targetRect.top - scrollerTop
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  return Math.min(maxScrollTop, Math.max(0, scroller.scrollTop + delta - SCROLL_TOP_PADDING_PX))
}

function scrollHeadingIntoView(
  heading: MarkdownHeadingItem,
  headings: readonly MarkdownHeadingItem[],
  container: HTMLElement | null,
  options: { skipIfSettled?: boolean } = {},
): boolean {
  const target = findHeadingElement(heading, headings, container)
  if (target === null) return false

  const behavior = resolveScrollBehavior()
  const scroller = findScrollableAncestor(target.parentElement, container)

  if (scroller !== null) {
    const nextTop = computeTargetScrollTop(target, scroller)
    if (options.skipIfSettled === true && Math.abs(scroller.scrollTop - nextTop) <= 2) {
      return true
    }
    if (
      isDocumentScroller(scroller) &&
      typeof window !== 'undefined' &&
      typeof window.scrollTo === 'function'
    ) {
      window.scrollTo({ top: nextTop, behavior })
    } else if (typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: nextTop, behavior })
    } else {
      scroller.scrollTop = nextTop
    }
    return true
  }

  if (options.skipIfSettled !== true) {
    target.scrollIntoView?.({ behavior, block: 'start' })
  }
  return true
}

function scrollContainerToTop(
  headings: readonly MarkdownHeadingItem[],
  container: HTMLElement | null,
  options: { skipIfSettled?: boolean } = {},
): boolean {
  if (typeof document === 'undefined') return false
  const firstHeadingEl =
    headings[0] !== undefined ? findHeadingElement(headings[0], headings, container) : null
  const scroller =
    findScrollableAncestor(firstHeadingEl?.parentElement ?? container, container) ?? container
  if (scroller === null) return false

  if (options.skipIfSettled === true && scroller.scrollTop <= 2) {
    return true
  }

  const behavior = resolveScrollBehavior()
  if (
    isDocumentScroller(scroller) &&
    typeof window !== 'undefined' &&
    typeof window.scrollTo === 'function'
  ) {
    window.scrollTo({ top: 0, behavior })
  } else if (typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top: 0, behavior })
  } else {
    scroller.scrollTop = 0
  }
  return true
}

function resolveActiveHeadingFromDom(
  headings: readonly MarkdownHeadingItem[],
  container: HTMLElement | null,
  mode: 'on-scroll' | 'on-open',
): string | null {
  if (typeof document === 'undefined' || headings.length === 0) return null

  const matched: Array<{ id: string; top: number }> = []
  let scroller: HTMLElement | null = null

  for (const heading of headings) {
    const el = findHeadingElement(heading, headings, container)
    if (el === null) continue
    if (scroller === null) {
      scroller = findScrollableAncestor(el.parentElement, container)
    }
    const scrollerTop =
      scroller !== null && !isDocumentScroller(scroller)
        ? scroller.getBoundingClientRect().top
        : container !== null
          ? container.getBoundingClientRect().top
          : 0
    matched.push({
      id: heading.id,
      top: el.getBoundingClientRect().top - scrollerTop,
    })
  }

  if (matched.length === 0) return null

  const minTop = Math.min(...matched.map((item) => item.top))
  const maxTop = Math.max(...matched.map((item) => item.top))
  const hasVerticalSpread = maxTop - minTop > 1
  const currentScrollTop = scroller?.scrollTop ?? container?.scrollTop ?? 0
  const hasScrolled = currentScrollTop > 0

  if (mode === 'on-open' && !hasScrolled) {
    return null
  }
  if (mode === 'on-scroll' && !hasVerticalSpread && !hasScrolled) {
    return null
  }

  let activeId = matched[0]!.id
  for (const item of matched) {
    if (item.top <= ACTIVE_HEADING_THRESHOLD_PX) {
      activeId = item.id
    } else {
      break
    }
  }
  return activeId
}

export function NoteOutlinePopover({
  headings,
  activeHeadingId = null,
  documentTitle,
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
  const [scrollTrackedId, setScrollTrackedId] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const popoverContentRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const hasCenteredOnOpenRef = useRef(false)
  const pendingJumpRef = useRef(false)
  const pendingScrollRafRef = useRef<number | null>(null)

  const headingsRef = useRef(headings)
  headingsRef.current = headings

  const effectiveActiveHeadingId = scrollTrackedId ?? activeHeadingId

  useEffect(() => {
    setScrollTrackedId(null)
  }, [headings])

  useEffect(() => {
    return () => {
      if (pendingScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingScrollRafRef.current)
        pendingScrollRafRef.current = null
      }
    }
  }, [])

  // Track active heading as the real scroll container scrolls (works on both desktop and mobile).
  useEffect(() => {
    if (typeof document === 'undefined' || headings.length < minHeadings) return
    const container = containerRef?.current ?? null
    const firstHeadingEl =
      headings[0] !== undefined ? findHeadingElement(headings[0], headings, container) : null
    const scroller =
      findScrollableAncestor(firstHeadingEl?.parentElement ?? container, container) ?? container
    if (scroller === null) return

    const target: EventTarget = isDocumentScroller(scroller) ? window : scroller
    let frameId = 0
    const onScroll = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        const nextId = resolveActiveHeadingFromDom(headingsRef.current, containerRef?.current ?? null, 'on-scroll')
        if (nextId !== null) setScrollTrackedId(nextId)
        return
      }
      if (frameId !== 0) return
      frameId = requestAnimationFrame(() => {
        frameId = 0
        const nextId = resolveActiveHeadingFromDom(headingsRef.current, containerRef?.current ?? null, 'on-scroll')
        if (nextId !== null) setScrollTrackedId(nextId)
      })
    }

    target.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (frameId !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId)
      }
      target.removeEventListener('scroll', onScroll)
    }
  }, [headings, minHeadings, containerRef, open])

  // Sync active heading immediately upon opening if the container has already been scrolled.
  useEffect(() => {
    if (!open) return
    const nextId = resolveActiveHeadingFromDom(headings, containerRef?.current ?? null, 'on-open')
    if (nextId !== null) {
      setScrollTrackedId(nextId)
    }
  }, [open, headings, containerRef])

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const normalizedQuery = query.trim().toLowerCase()
  const trimmedTitle = documentTitle?.trim() ?? ''
  const topFallbackLabel = t(OUTLINE_COPY.scrollToTop)
  const topDisplayLabel = trimmedTitle !== '' ? trimmedTitle : topFallbackLabel
  const showTopEntry =
    documentTitle !== undefined &&
    (normalizedQuery === '' ||
      trimmedTitle.toLowerCase().includes(normalizedQuery) ||
      topFallbackLabel.toLowerCase().includes(normalizedQuery))

  const filteredHeadings = useMemo(() => {
    if (normalizedQuery === '') return headings
    return headings.filter((h) => h.text.toLowerCase().includes(normalizedQuery))
  }, [headings, normalizedQuery])

  const filteredRef = useRef(filteredHeadings)
  filteredRef.current = filteredHeadings
  const showTopEntryRef = useRef(showTopEntry)
  showTopEntryRef.current = showTopEntry

  const handleSelect = (heading: MarkdownHeadingItem): void => {
    // Prevent Radix FocusScope's deferred onCloseAutoFocus from focusing the trigger
    // button at the top of the note, which would cancel scrolling and snap back to y=0.
    pendingJumpRef.current = true
    if (
      typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement &&
      popoverContentRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur()
    }

    setScrollTrackedId(heading.id)
    setOpen(false)
    setQuery('')
    onSelectHeading?.(heading)

    const container = containerRef?.current ?? null
    scrollHeadingIntoView(heading, headings, container)

    if (pendingScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingScrollRafRef.current)
      pendingScrollRafRef.current = null
    }
    // Re-apply after popover teardown & mobile keyboard/viewport settlement if needed.
    if (typeof requestAnimationFrame === 'function') {
      pendingScrollRafRef.current = requestAnimationFrame(() => {
        pendingScrollRafRef.current = null
        scrollHeadingIntoView(heading, headingsRef.current, containerRef?.current ?? null, {
          skipIfSettled: true,
        })
      })
    }
  }

  const handleScrollToTop = (): void => {
    pendingJumpRef.current = true
    if (
      typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement &&
      popoverContentRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur()
    }

    setScrollTrackedId(null)
    setOpen(false)
    setQuery('')

    const container = containerRef?.current ?? null
    scrollContainerToTop(headings, container)

    if (pendingScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingScrollRafRef.current)
      pendingScrollRafRef.current = null
    }
    if (typeof requestAnimationFrame === 'function') {
      pendingScrollRafRef.current = requestAnimationFrame(() => {
        pendingScrollRafRef.current = null
        scrollContainerToTop(headingsRef.current, containerRef?.current ?? null, {
          skipIfSettled: true,
        })
      })
    }
  }

  const handleSelectRef = useRef(handleSelect)
  handleSelectRef.current = handleSelect
  const handleScrollToTopRef = useRef(handleScrollToTop)
  handleScrollToTopRef.current = handleScrollToTop

  const navCount = (showTopEntry ? 1 : 0) + filteredHeadings.length

  const nav = useListKeyboardNav({
    count: navCount,
    initialIndex: navCount > 0 ? 0 : -1,
    enabled: open && navCount > 0,
    onSelect: (index) => {
      if (showTopEntryRef.current) {
        if (index === 0) {
          handleScrollToTopRef.current()
          return
        }
        const target = filteredRef.current[index - 1]
        if (target !== undefined) {
          handleSelectRef.current(target)
        }
        return
      }
      const target = filteredRef.current[index]
      if (target !== undefined) {
        handleSelectRef.current(target)
      }
    },
  })

  const setActiveIndex = nav.setActiveIndex
  useEffect(() => {
    if (!open) return
    if (navCount === 0) {
      setActiveIndex(-1)
      return
    }
    if (normalizedQuery === '' && effectiveActiveHeadingId !== null) {
      const activeIdx = filteredHeadings.findIndex((item) => item.id === effectiveActiveHeadingId)
      if (activeIdx >= 0) {
        setActiveIndex(activeIdx + (showTopEntry ? 1 : 0))
        return
      }
    }
    setActiveIndex(0)
  }, [
    open,
    normalizedQuery,
    effectiveActiveHeadingId,
    filteredHeadings,
    navCount,
    showTopEntry,
    setActiveIndex,
  ])

  // Auto-center the current heading inside `.notes-outline-list` on open without touching outer scroll ancestors.
  useEffect(() => {
    if (!open) {
      hasCenteredOnOpenRef.current = false
      return
    }
    if (hasCenteredOnOpenRef.current || normalizedQuery !== '' || effectiveActiveHeadingId === null) {
      return
    }
    const centerCurrentItem = (): void => {
      const listEl = listRef.current
      if (listEl === null) return
      const currentEl = listEl.querySelector<HTMLElement>('.notes-outline-item.is-current')
      if (currentEl === null) return
      const listRect = listEl.getBoundingClientRect()
      const itemRect = currentEl.getBoundingClientRect()
      const useOffsetGeometry =
        listRect.height === 0 && itemRect.height === 0 && currentEl.offsetHeight > 0
      const targetScrollTop = useOffsetGeometry
        ? currentEl.offsetTop - listEl.clientHeight / 2 + currentEl.offsetHeight / 2
        : itemRect.top -
          listRect.top +
          listEl.scrollTop -
          listEl.clientHeight / 2 +
          itemRect.height / 2
      const maxScrollTop = Math.max(0, listEl.scrollHeight - listEl.clientHeight)
      listEl.scrollTop = Math.min(maxScrollTop, Math.max(0, Math.round(targetScrollTop)))
      hasCenteredOnOpenRef.current = true
    }

    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(centerCurrentItem)
      return () => cancelAnimationFrame(rafId)
    }
    centerCurrentItem()
    return undefined
  }, [open, normalizedQuery, effectiveActiveHeadingId])

  if (headings.length < minHeadings) {
    return null
  }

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
        if (nextOpen) {
          pendingJumpRef.current = false
        }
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
          <Badge tone="neutral" className="notes-outline-count tabular-nums">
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
          onCloseAutoFocus={(event) => {
            if (pendingJumpRef.current) {
              pendingJumpRef.current = false
              event.preventDefault()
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
            ref={listRef}
            className="notes-outline-list"
            role="listbox"
            aria-label={t(OUTLINE_COPY.entriesAria)}
          >
            {navCount === 0 ? (
              <div className="notes-outline-empty">
                <EmptyState compact title={t(OUTLINE_COPY.noMatches)} />
              </div>
            ) : (
              <>
                {showTopEntry ? (
                  <>
                    <button
                      ref={nav.getItemRef(0)}
                      type="button"
                      role="option"
                      aria-selected={nav.activeIndex === 0}
                      data-outline-top="true"
                      className={[
                        'notes-outline-item',
                        'notes-outline-item--top',
                        nav.activeIndex === 0 ? 'is-selected' : undefined,
                      ]
                        .filter((token): token is string => token !== undefined)
                        .join(' ')}
                      title={
                        trimmedTitle !== ''
                          ? `${trimmedTitle} · ${t(OUTLINE_COPY.scrollToTopTitle)}`
                          : t(OUTLINE_COPY.scrollToTopTitle)
                      }
                      onPointerEnter={(event) => {
                        if (event.pointerType === 'mouse') {
                          nav.setActiveIndex(0)
                        }
                      }}
                      onClick={handleScrollToTop}
                    >
                      <span className="notes-outline-top-icon" aria-hidden="true">
                        <HelmxIcon name="file-text" size={12} />
                      </span>
                      <span className="notes-outline-text">{topDisplayLabel}</span>
                      {trimmedTitle !== '' ? (
                        <span className="notes-outline-top-meta">{topFallbackLabel}</span>
                      ) : null}
                    </button>
                    {filteredHeadings.length > 0 ? (
                      <div className="notes-outline-top-divider" aria-hidden="true" />
                    ) : null}
                  </>
                ) : null}
                {filteredHeadings.map((heading, index) => {
                  const navIndex = index + (showTopEntry ? 1 : 0)
                  const isSelected = navIndex === nav.activeIndex
                  const isActive =
                    effectiveActiveHeadingId !== null && heading.id === effectiveActiveHeadingId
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
                      ref={nav.getItemRef(navIndex)}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      aria-current={isActive ? 'location' : undefined}
                      data-level={heading.level}
                      data-heading-id={heading.id}
                      className={itemClass}
                      title={heading.text}
                      onPointerEnter={(event) => {
                        if (event.pointerType === 'mouse') {
                          nav.setActiveIndex(navIndex)
                        }
                      }}
                      onClick={() => handleSelect(heading)}
                    >
                      <span className="notes-outline-level mono">{`H${heading.level}`}</span>
                      <span className="notes-outline-text">{heading.text}</span>
                    </button>
                  )
                })}
              </>
            )}
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}
