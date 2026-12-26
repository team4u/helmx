/**
 * Compact `28px` (`sm` tier) reading-mode Outline Popover button (`NoteOutlinePopover`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react'
import {
  Button, EmptyState, HelmxIcon, OutlineTreeRow, Popover, PopoverContent, PopoverPortal, PopoverTrigger,
  SearchBox, findOutlineReadingIndex, formatShortcutDisplay, getOutlineHeadingParents, getOutlineReadingLine, listenForOutlineScrollInput,
  resolveLocalizedText, useListKeyboardNav, useOutlineTree, useScreenTabHost,
} from '@helmx/ui'
import { usePanelShortcut, useScreenParams } from '@helmx/plugin-client'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { isVisibleElement } from './shortcuts.ts'
import { slugifyHeadingText, type MarkdownHeadingItem } from './toc.ts'

export interface NoteOutlinePopoverProps {
  headings: readonly MarkdownHeadingItem[]
  activeHeadingId?: string | null
  documentTitle?: string
  locale: HelmxLocale
  minHeadings?: number
  enableShortcut?: boolean
  containerRef?: RefObject<HTMLElement | null>
  onSelectHeading?: (heading: MarkdownHeadingItem) => boolean | void
  align?: 'start' | 'center' | 'end'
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

const TOP_ITEM = { node: { id: '$document-top' }, depth: 0 }
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6'
const SCROLL_TOP_PADDING_PX = 12

function findHeadingElements(headings: readonly MarkdownHeadingItem[], container: HTMLElement | null) {
  const root = container?.querySelector('.notes-reader-prose-host') ?? container?.querySelector('.helmx-md-prosemirror') ?? container ?? document
  const elements = new Map<string, HTMLElement>()
  const counts = new Map<string, number>()
  // IDs win. For unlabelled DOM use occurrence within a level and slug, falling
  // back to ordinal only if the rendered and source counts at that level agree.
  const position = (level: number, text: string) => {
    const levelKey = `h${level}`
    const label = `${levelKey}:${slugifyHeadingText(text.replace(/\s+/g, ' ').trim())}`
    return [levelKey, label].map(key => {
      const index = counts.get(key) ?? 0
      counts.set(key, index + 1)
      return `${key}:${index}`
    })
  }
  for (const el of root.querySelectorAll<HTMLElement>(HEADING_SELECTOR)) {
    if (el.closest('.notes-outline-popover')) continue
    const id = el.id || el.dataset.headingId
    if (id && !elements.has(`#${id}`)) elements.set(`#${id}`, el)
    for (const key of position(Number(el.tagName.slice(1)), el.textContent ?? '')) elements.set(key, el)
  }
  const rendered = new Map(counts)
  counts.clear()
  const keys = headings.map(h => position(h.level, h.text))
  const matches = new Map<string, HTMLElement>()
  headings.forEach(({ id, level }, i) => {
    const [ordinal, label] = keys[i]!
    const complete = rendered.get(`h${level}`) === counts.get(`h${level}`)
    const el = elements.get(`#${id}`) ?? elements.get(label!) ?? (complete && elements.get(ordinal!))
    if (el) matches.set(id, el)
  })
  return matches
}

const isDocumentScroller = (el: HTMLElement): boolean =>
  el === document.scrollingElement || el === document.documentElement || el === document.body

function isVerticallyScrollable(el: HTMLElement, allowUnstyled = false): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false
  if (isDocumentScroller(el) || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return true
  const oy = window.getComputedStyle(el).overflowY
  return oy === 'auto' || oy === 'scroll' || oy === 'overlay' || (allowUnstyled && oy === '')
}

function findScrollableAncestor(start: HTMLElement | null, hintContainer: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null
  for (let cursor = start; cursor !== null; cursor = cursor.parentElement) {
    if (isVerticallyScrollable(cursor, cursor === hintContainer)) return cursor
  }
  if (hintContainer !== null && isVerticallyScrollable(hintContainer, true)) return hintContainer
  const scrollingEl = document.scrollingElement
  return scrollingEl instanceof HTMLElement && isVerticallyScrollable(scrollingEl) ? scrollingEl : null
}

function scrollToHeading(headings: readonly MarkdownHeadingItem[], container: HTMLElement | null, id?: string, retry = false) {
  const target = findHeadingElements(headings, container).get(id ?? headings[0]?.id ?? '')
  if (id && !target) return
  const scroller = findScrollableAncestor(target?.parentElement ?? container, container) ?? (!id ? container : null)
  const behavior = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
  if (!scroller) {
    if (!retry && id) target?.scrollIntoView?.({ behavior, block: 'start' })
    return
  }
  const page = isDocumentScroller(scroller)
  const offset = page ? 0 : scroller.getBoundingClientRect().top
  const desired = id && target ? scroller.scrollTop + target.getBoundingClientRect().top - offset - SCROLL_TOP_PADDING_PX : 0
  const top = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, desired))
  if (retry && Math.abs(scroller.scrollTop - top) <= 2) return
  const host = page && typeof window.scrollTo === 'function' ? window : scroller
  if (host.scrollTo) host.scrollTo({ top, behavior })
  else scroller.scrollTop = top
}

function resolveActiveHeadingFromDom(headings: readonly MarkdownHeadingItem[], container: HTMLElement | null): string | null {
  const elements = findHeadingElements(headings, container)
  const visible = [...elements].filter(([, element]) => !element.closest('[data-note-folded]'))
  const first = visible[0]?.[1]
  if (first === undefined) return null
  const scroller = findScrollableAncestor(first.parentElement, container) ?? container
  const line = scroller === null ? undefined : getOutlineReadingLine(scroller)
  if (line === undefined) return null
  const index = Math.max(0, findOutlineReadingIndex(visible.length, (i) => visible[i]![1].getBoundingClientRect().top, line))
  return visible[index]?.[0] ?? null
}

export function NoteOutlinePopover({
  headings, activeHeadingId = null, documentTitle, locale, minHeadings = 2, enableShortcut = true,
  containerRef, onSelectHeading, align = 'end', portalContainer, className,
}: NoteOutlinePopoverProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [scrollTrackedId, setScrollTrackedId] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const popoverContentRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const [keyboardNavigation, setKeyboardNavigation] = useState(false)
  const jumpLocked = useRef(false)
  const [manualIndex, setManualIndex] = useState<number>()
  const pendingJumpRef = useRef(false)
  const pendingScrollRafRef = useRef<number | null>(null)
  const { active: hostActive } = useScreenTabHost()
  const screenParams = useScreenParams()
  const fallbackPanel = screenParams?.isSplit === true ? 'split' : 'primary'

  const changeOpen = (next: boolean): void => {
    if (next) {
      pendingJumpRef.current = false
      if (!jumpLocked.current) setScrollTrackedId(resolveActiveHeadingFromDom(headings, containerRef?.current ?? null))
    } else {
      setQuery('')
      setManualIndex(undefined)
      setKeyboardNavigation(false)
    }
    setOpen(next)
  }

  usePanelShortcut(
    triggerRef,
    'toggle-outline',
    () => {
      const triggerEl = triggerRef.current
      if (!enableShortcut || !hostActive || headings.length < minHeadings || triggerEl === null || !isVisibleElement(triggerEl)) {
        return false
      }
      changeOpen(!open)
      return true
    },
    fallbackPanel,
  )

  const effectiveActiveHeadingId = scrollTrackedId ?? activeHeadingId

  useLayoutEffect(() => {
    setScrollTrackedId(null)
    jumpLocked.current = false
  }, [headings])
  useEffect(() => () => {
    if (pendingScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingScrollRafRef.current)
      pendingScrollRafRef.current = null
    }
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined' || headings.length < minHeadings) return
    const container = containerRef?.current ?? null
    const firstEl = findHeadingElements(headings, container).get(headings[0]?.id ?? '')
    const scroller = findScrollableAncestor(firstEl?.parentElement ?? container, container) ?? container
    if (scroller === null) return
    const target: EventTarget = isDocumentScroller(scroller) ? window : scroller
    let frameId = 0
    const updateTracked = (): void => {
      if (open && !jumpLocked.current) setScrollTrackedId(resolveActiveHeadingFromDom(headings, container))
    }
    const onScroll = (): void => {
      if (typeof requestAnimationFrame !== 'function') { updateTracked(); return }
      if (frameId === 0) frameId = requestAnimationFrame(() => { frameId = 0; updateTracked() })
    }
    const stopListening = listenForOutlineScrollInput(target, () => { jumpLocked.current = false })
    if (open) target.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (frameId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
      target.removeEventListener('scroll', onScroll)
      stopListening()
    }
  }, [open, headings, minHeadings, containerRef])

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const normalizedQuery = query.trim().toLowerCase()
  const trimmedTitle = documentTitle?.trim() ?? ''
  const topFallbackLabel = t(OUTLINE_COPY.scrollToTop)
  const topDisplayLabel = trimmedTitle || topFallbackLabel
  const showTopEntry = documentTitle !== undefined &&
    (normalizedQuery === '' || trimmedTitle.toLowerCase().includes(normalizedQuery) || topFallbackLabel.toLowerCase().includes(normalizedQuery))

  const treeNodes = useMemo(() => getOutlineHeadingParents(headings).map(({ heading, parent }) => ({
    id: heading.id, parentId: parent?.id, heading,
  })), [headings])
  const matches = useMemo(() => normalizedQuery === '' ? undefined
    : new Set(headings.filter((heading) => heading.text.toLowerCase().includes(normalizedQuery)).map(({ id }) => id)), [headings, normalizedQuery])
  const { rows, currentId, toggle, cancelOpeningScroll } = useOutlineTree(treeNodes, {
    matches, open, activeId: effectiveActiveHeadingId ?? undefined, listRef,
  })

  const jump = (heading?: MarkdownHeadingItem) => {
    const handled = heading && onSelectHeading?.(heading) === true
    pendingJumpRef.current = true
    jumpLocked.current = true
    if (document.activeElement instanceof HTMLElement && popoverContentRef.current?.contains(document.activeElement)) {
      document.activeElement.blur()
    }
    setScrollTrackedId(heading?.id ?? null)
    changeOpen(false)
    if (pendingScrollRafRef.current !== null) cancelAnimationFrame(pendingScrollRafRef.current)
    if (handled) return
    const scroll = (retry: boolean) => scrollToHeading(headings, containerRef?.current ?? null, heading?.id, retry)
    scroll(false)
    if (typeof requestAnimationFrame === 'function') pendingScrollRafRef.current = requestAnimationFrame(() => scroll(true))
  }

  const offset = Number(showTopEntry)
  const navCount = offset + rows.length
  const preferred = matches && showTopEntry ? -1 : rows.findIndex(({ node }) => matches ? matches.has(node.id) : node.id === currentId)
  const nav = useListKeyboardNav({
    count: navCount, enabled: open && navCount > 0, focusItems: true,
    scrollContainerRef: listRef, scrollOnKeyboardOnly: true, resetKey: normalizedQuery,
    activeIndex: manualIndex ?? (preferred < 0 ? 0 : preferred + offset), onActiveIndexChange: setManualIndex,
    onSelect: index => jump(rows[index - offset]?.node.heading),
  })
  const filter = (value: string) => {
    if (value.trim().toLowerCase() !== normalizedQuery) {
      setManualIndex(undefined)
      setKeyboardNavigation(false)
    }
    setQuery(value)
  }

  if (headings.length < minHeadings) return null

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && query !== '') {
      event.preventDefault(); event.stopPropagation(); filter(''); searchInputRef.current?.focus()
      return
    }
    if (event.target instanceof Element && event.target.closest('.search-box-clear, [data-outline-toggle]') && event.key === 'Enter') return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      setManualIndex(nav.activeIndex)
      setKeyboardNavigation(true)
      cancelOpeningScroll()
    }
    nav.onKeyDown(event)
  }

  const rowProps = (index: number) => ({
    ref: nav.getItemRef(index),
    selected: index === nav.activeIndex,
    keyboardTarget: keyboardNavigation && index === nav.activeIndex,
    className: 'notes-outline-item',
    onPointerEnter(event: PointerEvent) {
      if (event.pointerType !== 'mouse') return
      setKeyboardNavigation(false)
      setManualIndex(nav.activeIndex)
      nav.hoverIndex(index, event)
    },
    onFocus() {
      setManualIndex(index)
    },
  })

  const outlineShortcut = formatShortcutDisplay('Mod+G')

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          ref={triggerRef} variant="secondary" size="sm" icon="outline"
          className={['notes-outline-trigger shrink-0', open ? 'is-open' : '', className ?? ''].filter(Boolean).join(' ')}
          aria-label={t(OUTLINE_COPY.accessibilityLabel)}
          title={enableShortcut ? (locale === 'zh-CN' ? `大纲（${outlineShortcut}）` : `Outline (${outlineShortcut})`) : t(OUTLINE_COPY.triggerLabel)}
          data-notes-outline-trigger="true"
        >
          <span className="pane-action-label">{t(OUTLINE_COPY.triggerLabel)}</span>
        </Button>
      </PopoverTrigger>
      <PopoverPortal container={portalContainer ?? undefined}>
        <PopoverContent
          ref={popoverContentRef} tabIndex={-1} portalled={false} align={align} sideOffset={6}
          className="notes-outline-popover helmx-outline-popover-compact flex-col" data-helmx-outline-popover="true"
          aria-label={t(OUTLINE_COPY.accessibilityLabel)}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            const isCoarseTouch = typeof window !== 'undefined' && window.matchMedia?.('(hover: none) and (pointer: coarse)').matches === true
            if (isCoarseTouch) popoverContentRef.current?.focus({ preventScroll: true })
            else searchInputRef.current?.focus()
          }}
          onCloseAutoFocus={(event) => { if (pendingJumpRef.current) { pendingJumpRef.current = false; event.preventDefault() } }}
          onKeyDown={handleKeyDown}
        >
          <div className="notes-outline-header shrink-0">
            <SearchBox
              size="sm" surface="subtle" className="notes-outline-search w-full"
              inputRef={searchInputRef} value={query} onChange={filter}
              placeholder={t(OUTLINE_COPY.searchPlaceholder)} ariaLabel={t(OUTLINE_COPY.searchPlaceholder)}
              clearLabel={t(OUTLINE_COPY.clearSearch)} onCleared={() => searchInputRef.current?.focus()}
            />
          </div>
          <div ref={listRef} className="notes-outline-list helmx-outline-tree" role="tree" aria-label={t(OUTLINE_COPY.entriesAria)}
            onPointerDown={() => { setKeyboardNavigation(false); cancelOpeningScroll() }}
            onWheel={cancelOpeningScroll} onTouchMove={cancelOpeningScroll}>
            {navCount === 0 ? (
              <div className="notes-outline-empty p-2"><EmptyState compact title={t(OUTLINE_COPY.noMatches)} /></div>
            ) : (
              <>
                {showTopEntry ? (
                  <>
                    <OutlineTreeRow
                      {...rowProps(0)} item={TOP_ITEM} label={topDisplayLabel} data-outline-top="true"
                      title={trimmedTitle ? `${trimmedTitle} · ${t(OUTLINE_COPY.scrollToTopTitle)}` : t(OUTLINE_COPY.scrollToTopTitle)}
                      onClick={() => jump()}
                    >
                      <HelmxIcon name="file-text" size={12} className="notes-outline-top-icon" />
                      <span className="flex-1 truncate">{topDisplayLabel}</span>
                      {trimmedTitle ? <span className="notes-outline-top-meta shrink-0">{topFallbackLabel}</span> : null}
                    </OutlineTreeRow>
                    {rows.length > 0 ? <div className="notes-outline-top-divider shrink-0" aria-hidden="true" /> : null}
                  </>
                ) : null}
                {rows.map((item, index) => {
                  const heading = item.node.heading
                  const navIndex = index + offset
                  return (
                    <OutlineTreeRow
                      {...rowProps(navIndex)} key={heading.id} item={item} label={heading.text}
                      locale={locale} current={heading.id === currentId} data-heading-id={heading.id} title={heading.text}
                      onToggleBranch={matches === undefined ? toggle : undefined}
                      onClick={() => jump(heading)}
                    >
                      <span className="flex-1 truncate">{heading.text}</span>
                    </OutlineTreeRow>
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
