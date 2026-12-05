/**
 * Reusable `<TabSwitcherDialog>` primitive (`@helmx/ui`).
 *
 * Shared by the mobile workspace `[N]` tab switcher and `<TabStrip>` compact
 * mode:
 * - Built on `@helmx/ui` Radix `Dialog` (`DialogContent` automatically wires
 *   `useDialogFocusReturn`, focus trap, Escape dismissal, and overlay layering);
 * - Renders a mobile-friendly bottom sheet under `<= 680px` and a compact
 *   centered dialog on desktop (zero custom touch-drag physics);
 * - Optional MRU-first ordering via `mruKeys`;
 * - Instant client-side filtering via `<SearchBox surface="frameless" />` when
 *   `items.length >= searchThreshold` (default `6`), NEVER auto-focusing the
 *   search input on coarse touch / mobile viewports so the virtual keyboard
 *   never covers the list;
 * - Touch-friendly rows (`>= 44px` on mobile) with sibling `<IconButton>`
 *   close/pin triggers (`>= 36px` touch hit area on mobile; zero nested
 *   `<button>` elements; omitted on `fixed` tabs) and `useListKeyboardNav`;
 * - SSR `renderToString` safe and Fast Refresh compliant.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { hasRenderable } from '../has-renderable.js'
import { HelmxIcon, type HelmxIconName } from '../icons.js'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { IconButton } from './Button.js'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from './Dialog.js'
import { EmptyState } from './EmptyState.js'
import { SearchBox } from './SearchBox.js'
import { StatusLight } from './StatusLight.js'
import type { TabStripItem } from './tab-strip-model.js'
import { useListKeyboardNav } from './use-list-keyboard-nav.js'

/** Alias for a tab item rendered inside `<TabSwitcherDialog>` (carries optional `subtitle`). */
export type TabSwitcherItem = TabStripItem

/** Generic secondary action entry rendered inside an extra section of `<TabSwitcherDialog>`. */
export interface TabSwitcherActionItem {
  key: string
  label: string
  icon?: HelmxIconName
  title?: string
  subtitle?: ReactNode
  trailing?: ReactNode
}

/** Generic secondary section rendered below the primary tab list in `<TabSwitcherDialog>`. */
export interface TabSwitcherSection {
  label: string
  items: ReadonlyArray<TabSwitcherActionItem>
  onSelect: (key: string) => void
}

export interface TabSwitcherDialogLabels {
  /** Optional fallback dialog title when `title` prop is omitted. */
  title?: string
  /** Close dialog button label (defaults to localized `uiCopy.close`). */
  close?: string
  /** Prefix for each tab row's close button accessible name (defaults to `close`). */
  closeTab?: string
  /** Prefix for each preview tab row's pin button accessible name. */
  pin?: string
  /** Placeholder for the frameless search input. */
  searchPlaceholder?: string
  /** Accessible label for the frameless search input. */
  searchAriaLabel?: string
  /** Empty state text when `items` is empty. */
  emptyText?: string
  /** Empty state text when search filtering yields no matches. */
  noResultsText?: string
  /** Subtitle / count formatter shown next to the dialog title. */
  openTabsCount?: (count: number) => string
}

export interface TabSwitcherDialogProps {
  /** Controlled open state. */
  open: boolean
  /** Open state transition callback. */
  onOpenChange: (open: boolean) => void
  /** Dialog heading rendered in `DialogTitle` (falls back to `labels.title` or localized default). */
  title?: ReactNode
  /** Open tabs to display in the switcher. */
  items: ReadonlyArray<TabStripItem>
  /** Currently active tab key. */
  activeKey: string
  /** Optional most-recently-used key order; keys listed here surface first. */
  mruKeys?: ReadonlyArray<string>
  /** Invoked when a tab row is activated (also closes the dialog). */
  onActivate: (key: string) => void
  /** Optional close handler for non-fixed tabs (keeps the switcher open for multi-close). */
  onClose?: (key: string) => void
  /** Optional pin handler for non-fixed preview tabs. */
  onPin?: (key: string) => void
  /** Optional actions rendered in the header before the close button (e.g. `+ New Topic`). */
  headerActions?: ReactNode
  /** Optional footer bar (e.g. `Reopen last closed` / `Close others` / `Close all`). */
  footer?: ReactNode
  /** Optional secondary action sections rendered below the open-tabs list. */
  extraSections?: ReadonlyArray<TabSwitcherSection>
  /** Optional subtitle resolver per item (falls back to `item.subtitle`). */
  getItemSubtitle?: (item: TabStripItem) => ReactNode
  /** Minimum total tab count required to show the inline search box (default `6`). */
  searchThreshold?: number
  /** Search box placeholder override. */
  searchPlaceholder?: string
  /** Empty state copy override when there are no tabs. */
  emptyText?: string
  /** Optional localized labels. */
  labels?: TabSwitcherDialogLabels
  /** Force inline rendering without a DOM portal (SSR renders inline automatically). */
  inline?: boolean
  /** Extra class name appended to the dialog content container. */
  className?: string
}

function isMobileOrCoarseViewport(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches) return true
    if (window.matchMedia('(max-width: 680px)').matches) return true
  }
  if (typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 680) {
    return true
  }
  return false
}

function sortItemsByMru(
  items: ReadonlyArray<TabStripItem>,
  mruKeys: ReadonlyArray<string> | undefined,
): ReadonlyArray<TabStripItem> {
  if (mruKeys === undefined || mruKeys.length === 0 || items.length <= 1) {
    return items
  }
  const rank = new Map<string, number>()
  for (let i = 0; i < mruKeys.length; i++) {
    const key = mruKeys[i]!
    if (!rank.has(key)) {
      rank.set(key, i)
    }
  }
  if (rank.size === 0) return items

  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      mruRank: rank.get(item.key) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => {
      if (a.mruRank !== b.mruRank) return a.mruRank - b.mruRank
      return a.originalIndex - b.originalIndex
    })
    .map((entry) => entry.item)
}

function matchesQuery(item: TabStripItem, resolvedSubtitle: ReactNode, normalizedQuery: string): boolean {
  if (item.label.toLowerCase().includes(normalizedQuery)) return true
  if (item.title !== undefined && item.title.toLowerCase().includes(normalizedQuery)) return true
  if (item.subtitle !== undefined && item.subtitle.toLowerCase().includes(normalizedQuery)) return true
  if (typeof resolvedSubtitle === 'string' && resolvedSubtitle.toLowerCase().includes(normalizedQuery)) {
    return true
  }
  return false
}

function matchesActionItemQuery(item: TabSwitcherActionItem, normalizedQuery: string): boolean {
  if (item.label.toLowerCase().includes(normalizedQuery)) return true
  if (item.title !== undefined && item.title.toLowerCase().includes(normalizedQuery)) return true
  if (typeof item.subtitle === 'string' && item.subtitle.toLowerCase().includes(normalizedQuery)) {
    return true
  }
  return false
}

export function TabSwitcherDialog({
  open,
  onOpenChange,
  title,
  items,
  activeKey,
  mruKeys,
  onActivate,
  onClose,
  onPin,
  headerActions,
  footer,
  extraSections,
  getItemSubtitle,
  searchThreshold = 6,
  searchPlaceholder,
  emptyText,
  labels,
  inline,
  className,
}: TabSwitcherDialogProps): ReactNode {
  const t = useUiTranslator()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!open) {
      setQuery('')
    }
  }, [open])

  // Dismiss on browser back/forward or hash navigation without manipulating history.
  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const handleNavigate = (): void => {
      onOpenChangeRef.current(false)
    }
    window.addEventListener('popstate', handleNavigate)
    window.addEventListener('hashchange', handleNavigate)
    return () => {
      window.removeEventListener('popstate', handleNavigate)
      window.removeEventListener('hashchange', handleNavigate)
    }
  }, [open])

  const resolvedTitle = hasRenderable(title) ? title : (labels?.title ?? t(uiCopy.openTabs))
  const closeLabel = labels?.close ?? t(uiCopy.close)
  const closeTabLabel = labels?.closeTab ?? closeLabel
  const pinLabel = labels?.pin ?? t(uiCopy.keepTabOpen)
  const resolvedSearchPlaceholder =
    searchPlaceholder ?? labels?.searchPlaceholder ?? t(uiCopy.searchTabs)
  const resolvedSearchAriaLabel = labels?.searchAriaLabel ?? resolvedSearchPlaceholder
  const resolvedEmptyText = emptyText ?? labels?.emptyText ?? t(uiCopy.noOpenTabs)
  const resolvedNoResultsText = labels?.noResultsText ?? t(uiCopy.noMatchingTabs)

  const extraSectionsTotalItems = useMemo(() => {
    if (extraSections === undefined || extraSections.length === 0) return 0
    let count = 0
    for (const section of extraSections) {
      count += section.items.length
    }
    return count
  }, [extraSections])

  const totalCount = items.length + extraSectionsTotalItems
  const showSearch = totalCount >= searchThreshold

  const orderedItems = useMemo(() => sortItemsByMru(items, mruKeys), [items, mruKeys])

  const entries = useMemo(() => {
    const normalizedQuery = showSearch ? query.trim().toLowerCase() : ''
    const next: Array<{ item: TabStripItem; subtitle: ReactNode }> = []
    for (const item of orderedItems) {
      const subtitle = getItemSubtitle !== undefined ? getItemSubtitle(item) : item.subtitle
      if (normalizedQuery === '' || matchesQuery(item, subtitle, normalizedQuery)) {
        next.push({ item, subtitle })
      }
    }
    return next
  }, [orderedItems, getItemSubtitle, showSearch, query])

  const filteredExtraSections = useMemo(() => {
    if (extraSections === undefined || extraSections.length === 0) return []
    const normalizedQuery = showSearch ? query.trim().toLowerCase() : ''
    const sections: Array<{
      label: string
      onSelect: (key: string) => void
      items: ReadonlyArray<TabSwitcherActionItem>
      startIndex: number
    }> = []
    let offset = entries.length
    for (const section of extraSections) {
      const matchedItems =
        normalizedQuery === ''
          ? section.items
          : section.items.filter((item) => matchesActionItemQuery(item, normalizedQuery))
      if (matchedItems.length > 0) {
        sections.push({
          label: section.label,
          onSelect: section.onSelect,
          items: matchedItems,
          startIndex: offset,
        })
        offset += matchedItems.length
      }
    }
    return sections
  }, [extraSections, showSearch, query, entries.length])

  const totalVisibleCount = useMemo(() => {
    let count = entries.length
    for (const section of filteredExtraSections) {
      count += section.items.length
    }
    return count
  }, [entries.length, filteredExtraSections])

  const initialIndex = useMemo(() => {
    if (totalVisibleCount === 0) return -1
    const activeIdx = entries.findIndex((entry) => entry.item.key === activeKey)
    return activeIdx !== -1 ? activeIdx : 0
  }, [entries, activeKey, totalVisibleCount])

  const listNav = useListKeyboardNav({
    count: totalVisibleCount,
    initialIndex,
    enabled: open,
    onSelect: (index) => {
      if (index < entries.length) {
        const selected = entries[index]
        if (selected === undefined) return
        onActivate(selected.item.key)
        onOpenChange(false)
        return
      }
      for (const section of filteredExtraSections) {
        const localIndex = index - section.startIndex
        if (localIndex >= 0 && localIndex < section.items.length) {
          const selected = section.items[localIndex]
          if (selected === undefined) return
          section.onSelect(selected.key)
          onOpenChange(false)
          return
        }
      }
    },
  })

  // Keep highlight aligned with active tab or first match whenever dialog opens or query changes.
  useEffect(() => {
    if (!open) return
    listNav.setActiveIndex(initialIndex)
  }, [open, query, initialIndex, listNav.setActiveIndex])

  const handleContentKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    const target = event.target
    const isSearchInput =
      searchInputRef.current !== null && target === searchInputRef.current
    const isContainer = target === contentRef.current
    const isInsideList =
      target instanceof Element && target.closest('.helmx-tab-switcher-list') !== null
    if (!isSearchInput && !isContainer && !isInsideList) return

    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      listNav.onKeyDown(event)
      return
    }

    if (event.key === 'Enter' && (isSearchInput || isContainer)) {
      listNav.onKeyDown(event)
    }
  }

  const hasHeaderActions = hasRenderable(headerActions)
  const hasFooter = hasRenderable(footer)
  const countLabel = labels?.openTabsCount
    ? labels.openTabsCount(items.length)
    : String(items.length)

  return (
    <Dialog open={open} inline={inline} onOpenChange={onOpenChange}>
      <DialogPortal inline={inline}>
        <DialogOverlay className="helmx-modal-backdrop helmx-tab-switcher-backdrop">
          <DialogContent
            ref={contentRef}
            tabIndex={-1}
            aria-describedby={undefined}
            className={joinClass('helmx-modal', 'helmx-tab-switcher', className)}
            onKeyDown={handleContentKeyDown}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              if (showSearch && !isMobileOrCoarseViewport() && searchInputRef.current !== null) {
                searchInputRef.current.focus({ preventScroll: true })
                return
              }
              contentRef.current?.focus({ preventScroll: true })
            }}
            onEscapeKeyDown={(event) => {
              if (
                showSearch &&
                query !== '' &&
                typeof document !== 'undefined' &&
                document.activeElement === searchInputRef.current
              ) {
                event.preventDefault()
                setQuery('')
              }
            }}
          >
            <div className="helmx-tab-switcher-header">
              <div className="helmx-tab-switcher-heading">
                <DialogTitle className="helmx-modal-title helmx-tab-switcher-title">
                  {resolvedTitle}
                </DialogTitle>
                <span className="helmx-tab-switcher-count tabular-nums">{countLabel}</span>
              </div>
              <div className="helmx-tab-switcher-header-actions">
                {hasHeaderActions && headerActions}
                <DialogClose asChild>
                  <IconButton icon="x" size="sm" variant="ghost" label={closeLabel} />
                </DialogClose>
              </div>
            </div>

            {showSearch && (
              <div className="helmx-tab-switcher-search">
                <SearchBox
                  value={query}
                  onChange={setQuery}
                  surface="frameless"
                  size="md"
                  clearOnEscape={false}
                  inputRef={searchInputRef}
                  placeholder={resolvedSearchPlaceholder}
                  ariaLabel={resolvedSearchAriaLabel}
                  onCleared={() => {
                    if (!isMobileOrCoarseViewport()) {
                      searchInputRef.current?.focus({ preventScroll: true })
                    }
                  }}
                />
              </div>
            )}

            <div className="helmx-tab-switcher-body">
              {entries.length === 0 && filteredExtraSections.length === 0 ? (
                <EmptyState
                  compact
                  title={totalCount === 0 ? resolvedEmptyText : resolvedNoResultsText}
                />
              ) : (
                <>
                  {entries.length > 0 && (
                    <div role="list" className="helmx-tab-switcher-list">
                      {entries.map(({ item, subtitle }, index) => {
                        const isActive = item.key === activeKey
                        const isHighlighted = index === listNav.activeIndex
                        const isFixed = item.fixed === true
                        const isPreview = item.preview === true
                        const isDirty = item.dirty === true
                        const canPin = !isFixed && isPreview && onPin !== undefined
                        const closable = !isFixed && onClose !== undefined
                        const hasSubtitle = hasRenderable(subtitle)

                        return (
                          <div
                            key={item.key}
                            ref={listNav.getItemRef(index)}
                            role="listitem"
                            className={joinClass(
                              'helmx-tab-switcher-row',
                              isActive ? 'is-active' : undefined,
                              isHighlighted ? 'is-highlighted' : undefined,
                            )}
                            data-tab-key={item.key}
                            data-active={isActive ? 'true' : undefined}
                            data-highlighted={isHighlighted ? 'true' : undefined}
                            data-preview={isPreview ? 'true' : undefined}
                            data-dirty={isDirty ? 'true' : undefined}
                            onMouseEnter={() => listNav.setActiveIndex(index)}
                          >
                            <button
                              type="button"
                              className="helmx-tab-switcher-item"
                              aria-current={isActive ? 'true' : undefined}
                              title={item.title ?? item.label}
                              onClick={() => {
                                onActivate(item.key)
                                onOpenChange(false)
                              }}
                            >
                              {(item.statusTone !== undefined || item.icon !== undefined) && (
                                <span className="helmx-tab-switcher-leading">
                                  {item.statusTone !== undefined && (
                                    <StatusLight
                                      tone={item.statusTone}
                                      size="sm"
                                      decorative
                                      title={item.statusLabel}
                                      className="helmx-tab-switcher-status"
                                    />
                                  )}
                                  {item.icon !== undefined && (
                                    <span className="helmx-tab-switcher-icon" aria-hidden="true">
                                      <HelmxIcon name={item.icon} size={15} />
                                    </span>
                                  )}
                                </span>
                              )}
                              <span className="helmx-tab-switcher-text">
                                <span className="helmx-tab-switcher-title-line">
                                  <span
                                    className={joinClass(
                                      'helmx-tab-switcher-label',
                                      isPreview ? 'is-preview' : undefined,
                                    )}
                                  >
                                    {item.label}
                                  </span>
                                  {isDirty && (
                                    <span className="helmx-tab-switcher-dirty" aria-hidden="true" />
                                  )}
                                </span>
                                {hasSubtitle && (
                                  <span className="helmx-tab-switcher-subtitle">{subtitle}</span>
                                )}
                              </span>
                              {isActive && (
                                <span className="helmx-tab-switcher-active-mark" aria-hidden="true">
                                  <HelmxIcon name="check" size={14} />
                                </span>
                              )}
                            </button>

                            {(canPin || closable) && (
                              <div className="helmx-tab-switcher-row-actions">
                                {canPin && (
                                  <IconButton
                                    icon="check"
                                    size="sm"
                                    variant="ghost"
                                    label={`${pinLabel} ${item.label}`}
                                    className="helmx-tab-switcher-action-btn"
                                    onClick={() => onPin(item.key)}
                                  />
                                )}
                                {closable && (
                                  <IconButton
                                    icon="x"
                                    size="sm"
                                    variant="ghost"
                                    label={`${closeTabLabel} ${item.label}`}
                                    className="helmx-tab-switcher-close"
                                    onClick={() => onClose(item.key)}
                                  />
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {filteredExtraSections.map((section, sectionIdx) => (
                    <div
                      key={`${sectionIdx}:${section.label}`}
                      className="helmx-tab-switcher-section"
                    >
                      <div className="helmx-tab-switcher-section-label">{section.label}</div>
                      <div role="list" className="helmx-tab-switcher-list">
                        {section.items.map((item, itemIdx) => {
                          const flatIndex = section.startIndex + itemIdx
                          const isHighlighted = flatIndex === listNav.activeIndex
                          const hasSubtitle = hasRenderable(item.subtitle)
                          const hasTrailing = hasRenderable(item.trailing)

                          return (
                            <div
                              key={item.key}
                              ref={listNav.getItemRef(flatIndex)}
                              role="listitem"
                              className={joinClass(
                                'helmx-tab-switcher-row',
                                isHighlighted ? 'is-highlighted' : undefined,
                              )}
                              data-section-item-key={item.key}
                              data-highlighted={isHighlighted ? 'true' : undefined}
                              onMouseEnter={() => listNav.setActiveIndex(flatIndex)}
                            >
                              <button
                                type="button"
                                className="helmx-tab-switcher-item"
                                title={item.title ?? item.label}
                                onClick={() => {
                                  section.onSelect(item.key)
                                  onOpenChange(false)
                                }}
                              >
                                {item.icon !== undefined && (
                                  <span className="helmx-tab-switcher-leading">
                                    <span className="helmx-tab-switcher-icon" aria-hidden="true">
                                      <HelmxIcon name={item.icon} size={15} />
                                    </span>
                                  </span>
                                )}
                                <span className="helmx-tab-switcher-text">
                                  <span className="helmx-tab-switcher-title-line">
                                    <span className="helmx-tab-switcher-label">{item.label}</span>
                                  </span>
                                  {hasSubtitle && (
                                    <span className="helmx-tab-switcher-subtitle">
                                      {item.subtitle}
                                    </span>
                                  )}
                                </span>
                                {hasTrailing && (
                                  <span className="helmx-tab-switcher-trailing">
                                    {item.trailing}
                                  </span>
                                )}
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>

            {hasFooter && <div className="helmx-tab-switcher-footer">{footer}</div>}
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  )
}
