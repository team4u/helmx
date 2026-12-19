/**
 * Compact `28px` (`sm` tier) reading-mode Outline Popover button (`NoteOutlinePopover`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import {
  Button, EmptyState, HelmxIcon, OutlineTreeRow, Popover, PopoverContent, PopoverPortal, PopoverTrigger,
  SearchBox, formatShortcutDisplay, getOutlineHeadingParents, resolveLocalizedText, useListKeyboardNav, useOutlineTree, useScreenTabHost,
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
const ACTIVE_HEADING_THRESHOLD_PX = 64

const normalizeDomHeadingText = (raw: string): string => raw.replace(/\s+/g, ' ').trim()
const isExcludedHeadingNode = (el: HTMLElement): boolean => el.closest('.notes-outline-popover') !== null
const getProseSearchRoot = (container: HTMLElement | null): ParentNode =>
  container
    ? (container.querySelector<HTMLElement>('.notes-reader-prose-host') ??
        container.querySelector<HTMLElement>('.helmx-md-prosemirror') ??
        container)
    : document

function findHeadingElements(headings: readonly MarkdownHeadingItem[], container: HTMLElement | null): Map<string, HTMLElement> {
  const matches = new Map<string, HTMLElement>()
  if (typeof document === 'undefined') return matches
  const root = getProseSearchRoot(container)
  const byId = new Map<string, HTMLElement>()
  const byLevel = new Map<number, HTMLElement[]>()
  const byLabel = new Map<string, HTMLElement[]>()
  const levels = new Map<number, number>()
  const positionByLevel = new Map<number, number>()
  const seenLabels = new Map<string, number>()
  const labelKey = (level: number, text: string) => `${level}:${slugifyHeadingText(text)}`
  const group = <K,>(map: Map<K, HTMLElement[]>, key: K, element: HTMLElement): void => {
    const items = map.get(key)
    if (items) items.push(element)
    else map.set(key, [element])
  }
  for (const heading of headings) levels.set(heading.level, (levels.get(heading.level) ?? 0) + 1)
  for (const element of root.querySelectorAll<HTMLElement>(HEADING_SELECTOR)) {
    if (isExcludedHeadingNode(element)) continue
    const level = Number(element.tagName.slice(1))
    const id = element.id || element.dataset['headingId']
    if (id && !byId.has(id)) byId.set(id, element)
    group(byLevel, level, element)
    group(byLabel, labelKey(level, normalizeDomHeadingText(element.textContent ?? '')), element)
  }
  for (const heading of headings) {
    const key = labelKey(heading.level, heading.text)
    const seen = seenLabels.get(key) ?? 0
    const levelIndex = positionByLevel.get(heading.level) ?? 0
    const sameLevel = byLevel.get(heading.level)
    const matched = byId.get(heading.id) ?? byLabel.get(key)?.[seen]
      ?? (sameLevel?.length === levels.get(heading.level) ? sameLevel?.[levelIndex] : undefined)
    if (matched) matches.set(heading.id, matched)
    positionByLevel.set(heading.level, levelIndex + 1)
    seenLabels.set(key, seen + 1)
  }
  return matches
}

function findHeadingElement(heading: MarkdownHeadingItem, headings: readonly MarkdownHeadingItem[], container: HTMLElement | null): HTMLElement | null {
  return findHeadingElements(headings, container).get(heading.id) ?? null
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

const resolveScrollBehavior = (): ScrollBehavior =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true ? 'auto' : 'smooth'

function applyScrollTop(scroller: HTMLElement, top: number, behavior: ScrollBehavior): void {
  if (isDocumentScroller(scroller) && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    window.scrollTo({ top, behavior })
  } else if (typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top, behavior })
  } else {
    scroller.scrollTop = top
  }
}

function scrollHeadingIntoView(
  heading: MarkdownHeadingItem, headings: readonly MarkdownHeadingItem[], container: HTMLElement | null, skipIfSettled = false,
): boolean {
  const target = findHeadingElement(heading, headings, container)
  if (target === null) return false
  const behavior = resolveScrollBehavior()
  const scroller = findScrollableAncestor(target.parentElement, container)
  if (scroller !== null) {
    const scrollerTop = isDocumentScroller(scroller) ? 0 : scroller.getBoundingClientRect().top
    const nextTop = Math.min(
      Math.max(0, scroller.scrollHeight - scroller.clientHeight),
      Math.max(0, scroller.scrollTop + target.getBoundingClientRect().top - scrollerTop - SCROLL_TOP_PADDING_PX),
    )
    if (!skipIfSettled || Math.abs(scroller.scrollTop - nextTop) > 2) applyScrollTop(scroller, nextTop, behavior)
    return true
  }
  if (!skipIfSettled) target.scrollIntoView?.({ behavior, block: 'start' })
  return true
}

function scrollContainerToTop(
  headings: readonly MarkdownHeadingItem[], container: HTMLElement | null, skipIfSettled = false,
): boolean {
  if (typeof document === 'undefined') return false
  const firstEl = headings[0] !== undefined ? findHeadingElement(headings[0], headings, container) : null
  const scroller = findScrollableAncestor(firstEl?.parentElement ?? container, container) ?? container
  if (scroller === null) return false
  if (!skipIfSettled || scroller.scrollTop > 2) applyScrollTop(scroller, 0, resolveScrollBehavior())
  return true
}

function resolveActiveHeadingFromDom(
  headings: readonly MarkdownHeadingItem[], container: HTMLElement | null, mode: 'on-scroll' | 'on-open',
): string | null {
  if (typeof document === 'undefined' || headings.length === 0) return null
  const elements = findHeadingElements(headings, container)
  const first = elements.values().next().value as HTMLElement | undefined
  const scroller = first ? findScrollableAncestor(first.parentElement, container) : null
  const scrollerTop = scroller !== null && !isDocumentScroller(scroller)
    ? scroller.getBoundingClientRect().top
    : (container?.getBoundingClientRect().top ?? 0)
  const matched: Array<{ id: string; top: number }> = []
  for (const [id, element] of elements) {
    if (!element.closest('[data-note-folded]')) matched.push({ id, top: element.getBoundingClientRect().top - scrollerTop })
  }
  if (matched.length === 0) return null
  const tops = matched.map((m) => m.top)
  const hasScrolled = (scroller?.scrollTop ?? container?.scrollTop ?? 0) > 0
  if ((mode === 'on-open' && !hasScrolled) || (mode === 'on-scroll' && Math.max(...tops) - Math.min(...tops) <= 1 && !hasScrolled)) {
    return null
  }
  let activeId = matched[0]!.id
  for (const item of matched) {
    if (item.top <= ACTIVE_HEADING_THRESHOLD_PX) activeId = item.id
    else break
  }
  return activeId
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
  const hasCenteredOnOpenRef = useRef(false)
  const userMovedWhileOpenRef = useRef(false)
  const prevQueryRef = useRef('')
  const pendingJumpRef = useRef(false)
  const pendingScrollRafRef = useRef<number | null>(null)
  const headingsRef = useRef(headings)
  headingsRef.current = headings
  const { active: hostActive } = useScreenTabHost()
  const screenParams = useScreenParams()
  const fallbackPanel = screenParams?.isSplit === true ? 'split' : 'primary'

  usePanelShortcut(
    triggerRef,
    'toggle-outline',
    () => {
      const triggerEl = triggerRef.current
      if (!enableShortcut || !hostActive || headingsRef.current.length < minHeadings || triggerEl === null || !isVisibleElement(triggerEl, { checkInert: true, checkVisibilityStyle: true })) {
        return false
      }
      setOpen((prev) => {
        const next = !prev
        if (next) pendingJumpRef.current = false
        else setQuery('')
        return next
      })
      return true
    },
    fallbackPanel,
  )

  const effectiveActiveHeadingId = scrollTrackedId ?? activeHeadingId

  useEffect(() => { setScrollTrackedId(null) }, [headings])
  useEffect(() => () => {
    if (pendingScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingScrollRafRef.current)
      pendingScrollRafRef.current = null
    }
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined' || headings.length < minHeadings) return
    const container = containerRef?.current ?? null
    const firstEl = headings[0] !== undefined ? findHeadingElement(headings[0], headings, container) : null
    const scroller = findScrollableAncestor(firstEl?.parentElement ?? container, container) ?? container
    if (scroller === null) return
    const target: EventTarget = isDocumentScroller(scroller) ? window : scroller
    let frameId = 0
    const updateTracked = (): void => {
      const nextId = resolveActiveHeadingFromDom(headingsRef.current, containerRef?.current ?? null, 'on-scroll')
      if (nextId !== null) setScrollTrackedId(nextId)
    }
    const onScroll = (): void => {
      if (typeof requestAnimationFrame !== 'function') { updateTracked(); return }
      if (frameId === 0) frameId = requestAnimationFrame(() => { frameId = 0; updateTracked() })
    }
    target.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (frameId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
      target.removeEventListener('scroll', onScroll)
    }
  }, [headings, minHeadings, containerRef, open])

  useEffect(() => {
    if (!open) return
    const nextId = resolveActiveHeadingFromDom(headings, containerRef?.current ?? null, 'on-open')
    if (nextId !== null) setScrollTrackedId(nextId)
  }, [open, headings, containerRef])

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
  const { rows, resolveCurrentId, toggle } = useOutlineTree(treeNodes, matches)
  const currentId = resolveCurrentId(effectiveActiveHeadingId ?? undefined)
  const visibleRowsRef = useRef(rows)
  visibleRowsRef.current = rows
  const showTopEntryRef = useRef(showTopEntry)
  showTopEntryRef.current = showTopEntry

  const runJumpAndClose = (trackedId: string | null, performScroll: (skipIfSettled: boolean) => void): void => {
    pendingJumpRef.current = true
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement && popoverContentRef.current?.contains(document.activeElement)) {
      document.activeElement.blur()
    }
    setScrollTrackedId(trackedId); setOpen(false); setQuery('')
    performScroll(false)
    if (pendingScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingScrollRafRef.current); pendingScrollRafRef.current = null
    }
    if (typeof requestAnimationFrame === 'function') {
      pendingScrollRafRef.current = requestAnimationFrame(() => { pendingScrollRafRef.current = null; performScroll(true) })
    }
  }

  const handleSelect = (heading: MarkdownHeadingItem): void => {
    const handled = onSelectHeading?.(heading) === true
    runJumpAndClose(heading.id, (skip) => handled || scrollHeadingIntoView(heading, headingsRef.current, containerRef?.current ?? null, skip))
  }
  const handleScrollToTop = (): void => {
    runJumpAndClose(null, (skip) => scrollContainerToTop(headingsRef.current, containerRef?.current ?? null, skip))
  }
  const actionsRef = useRef({ handleSelect, handleScrollToTop })
  actionsRef.current = { handleSelect, handleScrollToTop }

  const navCount = (showTopEntry ? 1 : 0) + rows.length
  const nav = useListKeyboardNav({
    count: navCount,
    focusItems: true,
    initialIndex: navCount > 0 ? 0 : -1,
    enabled: open && navCount > 0,
    onSelect: (index) => {
      if (showTopEntryRef.current && index === 0) { actionsRef.current.handleScrollToTop(); return }
      const target = visibleRowsRef.current[showTopEntryRef.current ? index - 1 : index]?.node.heading
      if (target !== undefined) actionsRef.current.handleSelect(target)
    },
  })

  const setActiveIndex = nav.setActiveIndex
  useEffect(() => {
    if (!open) {
      userMovedWhileOpenRef.current = false
      prevQueryRef.current = ''
      return
    }
    const queryChanged = prevQueryRef.current !== normalizedQuery
    prevQueryRef.current = normalizedQuery
    if (queryChanged) userMovedWhileOpenRef.current = false
    if (userMovedWhileOpenRef.current) return
    if (navCount === 0) { setActiveIndex(-1); return }
    if (currentId !== undefined && matches === undefined) {
      const activeIdx = rows.findIndex(({ node }) => node.id === currentId)
      if (activeIdx >= 0) { setActiveIndex(activeIdx + (showTopEntry ? 1 : 0)); return }
    }
    const firstMatch = matches === undefined || showTopEntry ? -1 : rows.findIndex(({ node }) => matches.has(node.id))
    setActiveIndex(Math.max(0, firstMatch))
  }, [open, normalizedQuery, currentId, matches, rows, navCount, showTopEntry, setActiveIndex])

  useEffect(() => {
    if (!open) { hasCenteredOnOpenRef.current = false; return }
    if (hasCenteredOnOpenRef.current || normalizedQuery !== '' || currentId === undefined) return
    const centerCurrentItem = (): void => {
      const listEl = listRef.current
      const currentEl = listEl?.querySelector<HTMLElement>('.notes-outline-item.is-current')
      if (!listEl || !currentEl) return
      const listRect = listEl.getBoundingClientRect()
      const itemRect = currentEl.getBoundingClientRect()
      const useOffset = listRect.height === 0 && itemRect.height === 0 && currentEl.offsetHeight > 0
      const targetScrollTop = useOffset
        ? currentEl.offsetTop - listEl.clientHeight / 2 + currentEl.offsetHeight / 2
        : itemRect.top - listRect.top + listEl.scrollTop - listEl.clientHeight / 2 + itemRect.height / 2
      listEl.scrollTop = Math.min(Math.max(0, listEl.scrollHeight - listEl.clientHeight), Math.max(0, Math.round(targetScrollTop)))
      hasCenteredOnOpenRef.current = true
    }
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(centerCurrentItem)
      return () => cancelAnimationFrame(rafId)
    }
    centerCurrentItem()
    return undefined
  }, [open, normalizedQuery, currentId])

  if (headings.length < minHeadings) return null

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && query !== '') {
      event.preventDefault(); event.stopPropagation(); setQuery(''); searchInputRef.current?.focus()
      return
    }
    if (event.target instanceof Element && event.target.closest('.search-box-clear, [data-outline-toggle]') && event.key === 'Enter') return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      userMovedWhileOpenRef.current = true
    }
    nav.onKeyDown(event)
  }

  const outlineShortcut = formatShortcutDisplay('Mod+G')

  return (
    <Popover open={open} onOpenChange={(nextOpen) => { if (nextOpen) pendingJumpRef.current = false; setOpen(nextOpen); if (!nextOpen) setQuery('') }}>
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
              inputRef={searchInputRef} value={query} onChange={setQuery}
              placeholder={t(OUTLINE_COPY.searchPlaceholder)} ariaLabel={t(OUTLINE_COPY.searchPlaceholder)}
              clearLabel={t(OUTLINE_COPY.clearSearch)} onCleared={() => searchInputRef.current?.focus()}
            />
          </div>
          <div ref={listRef} className="notes-outline-list helmx-outline-tree" role="tree" aria-label={t(OUTLINE_COPY.entriesAria)}>
            {navCount === 0 ? (
              <div className="notes-outline-empty p-2"><EmptyState compact title={t(OUTLINE_COPY.noMatches)} /></div>
            ) : (
              <>
                {showTopEntry ? (
                  <>
                    <OutlineTreeRow
                      item={TOP_ITEM} label={topDisplayLabel} ref={nav.getItemRef(0)} selected={nav.activeIndex === 0}
                      data-outline-top="true" className="notes-outline-item"
                      title={trimmedTitle ? `${trimmedTitle} · ${t(OUTLINE_COPY.scrollToTopTitle)}` : t(OUTLINE_COPY.scrollToTopTitle)}
                      onPointerEnter={(event) => {
                        if (event.pointerType !== 'mouse') return
                        userMovedWhileOpenRef.current = true
                        nav.hoverIndex(0, event)
                      }}
                      onFocus={() => { userMovedWhileOpenRef.current = true; nav.setActiveIndex(0) }}
                      onClick={handleScrollToTop}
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
                  const navIndex = index + (showTopEntry ? 1 : 0)
                  return (
                    <OutlineTreeRow
                      key={heading.id} item={item} label={heading.text} ref={nav.getItemRef(navIndex)}
                      locale={locale} selected={navIndex === nav.activeIndex} current={heading.id === currentId}
                      onToggleBranch={matches === undefined ? toggle : undefined}
                      data-heading-id={heading.id} className="notes-outline-item" title={heading.text}
                      onPointerEnter={(event) => {
                        if (event.pointerType !== 'mouse') return
                        userMovedWhileOpenRef.current = true
                        nav.hoverIndex(navIndex, event)
                      }}
                      onFocus={() => { userMovedWhileOpenRef.current = true; nav.setActiveIndex(navIndex) }}
                      onClick={() => handleSelect(heading)}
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
