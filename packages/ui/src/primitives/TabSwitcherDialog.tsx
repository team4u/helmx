/**
 * Reusable `<TabSwitcherDialog>` primitive (`@helmx/ui`).
 *
 * Shared by the mobile workspace `[N]` tab switcher and `<TabStrip>` compact
 * mode:
 * - Built on `@helmx/ui` Radix `Dialog` (`DialogContent` automatically wires
 *   `useDialogFocusReturn`, focus trap, Escape dismissal, and overlay layering);
 * - Renders a mobile-friendly bottom sheet under `<= 680px` and a compact
 *   centered dialog on desktop (zero custom touch-drag physics);
 * - Preserves stable `items` tab order and centers the active row into view on open;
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
  useCallback,
  useEffect,
  useId,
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
import { Button, IconButton } from './Button.js'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from './Dialog.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from './DropdownMenu.js'
import { EmptyState } from './FeedbackPrimitives.js'
import { SearchBox } from './SearchBox.js'
import { StatusLight } from './StatusLight.js'
import type { StatusLightTone } from './status-light-model.js'
import { SegmentedControl, TabCount } from './Tabs.js'
import { buildTabDisplayGroups, hasRenderableMenuItems } from './tab-group-model.js'
import { TabIndicatorSlot } from './TabIndicatorSlot.js'
import type { TabStripItem } from './tab-strip-model.js'
import { isImeComposingEvent, type SegmentedControlItem } from './primitive-helpers.js'
import { useTabSwipe } from './use-horizontal-swipe.js'
import { useListKeyboardNav } from './use-list-keyboard-nav.js'

/** Alias for a tab item rendered inside `<TabSwitcherDialog>` (carries optional `subtitle`). */
export type TabSwitcherItem = TabStripItem

/** Optional segmented header mode entry rendered inside `<TabSwitcherDialog>` when `modes.length >= 2`. */
export interface TabSwitcherModeTab {
  readonly id: string
  readonly label: ReactNode
  readonly count?: number
  readonly statusTone?: StatusLightTone
  readonly statusLabel?: string
  readonly ariaLabel?: string
}

/** Generic secondary action entry rendered inside an extra section of `<TabSwitcherDialog>`. */
export interface TabSwitcherActionItem {
  key: string
  label: string
  icon?: HelmxIconName
  title?: string
  subtitle?: ReactNode
  trailing?: ReactNode
}

/** Optional semantic grouping bucket for `<TabSwitcherDialog>` when many cross-domain tabs are open. */
export interface TabSwitcherGroup {
  id: string
  label: string
  icon?: HelmxIconName
  /** Tab keys belonging to this group. */
  itemKeys: ReadonlyArray<string>
  /** Optional directory/overview shortcut label rendered in the group header. */
  directoryLabel?: string
  /** Invoked when clicking the group header directory button (also closes the dialog). */
  onOpenDirectory?: () => void
  /** Optional close-group callback; shown only when not searching and >= 2 closable tabs exist in the group. */
  onCloseGroup?: () => void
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
  /** Accessible label for the header `...` actions menu trigger (defaults to localized `uiCopy.tabActions`). */
  moreActions?: string
  /** Prefix for each tab row's close button accessible name (defaults to `close`). */
  closeTab?: string
  /** Prefix for each preview tab row's pin button accessible name. */
  pin?: string
  /** Prefix for each group header's close-group button accessible name. */
  closeGroup?: string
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
  /** Accessible label for the header mode segmented control when `modes` is provided. */
  modesAriaLabel?: string
}

export interface TabSwitcherDialogProps {
  /** Controlled open state. */
  open: boolean
  /** Open state transition callback. */
  onOpenChange: (open: boolean) => void
  /** Dialog heading rendered in `DialogTitle` (falls back to `labels.title` or localized default). */
  title?: ReactNode
  /** Optional segmented header modes; renders a `<SegmentedControl>` in the heading when `>= 2` modes are provided. */
  modes?: ReadonlyArray<TabSwitcherModeTab>
  /** Controlled active mode id when `modes` is provided (defaults to the first mode id). */
  activeMode?: string
  /** Invoked when the user switches the active header mode. */
  onModeChange?: (modeId: string) => void
  /** Enable horizontal touch swipe across `modes` when `>= 2` modes are present (default `true`). */
  swipeModes?: boolean
  /** Optional custom body replacing the built-in tab search box and tab list. */
  customBody?: ReactNode
  /** Open tabs to display in the switcher. */
  items: ReadonlyArray<TabStripItem>
  /** Currently active tab key. */
  activeKey: string
  /** Invoked when a tab row is activated (also closes the dialog). */
  onActivate: (key: string) => void
  /** Optional close handler for non-fixed tabs (keeps the switcher open for multi-close). */
  onClose?: (key: string) => void
  /** Optional pin handler for non-fixed preview tabs. */
  onPin?: (key: string) => void
  /** Optional actions rendered in the header before the `...` menu and close button (e.g. `+ New Topic`). */
  headerActions?: ReactNode
  /** Optional dropdown menu items rendered inside the header `...` actions menu (e.g. Reopen closed / Close others / Close all). */
  menuItems?: ReactNode
  /** Optional semantic groups for automatic sectioned layout when `items.length >= groupThreshold` and >= 2 groups are populated. */
  groups?: ReadonlyArray<TabSwitcherGroup>
  /** Minimum open tab count required to activate sectioned group headers (default `4`). */
  groupThreshold?: number
  /** Optional secondary action sections rendered below the open-tabs list. */
  extraSections?: ReadonlyArray<TabSwitcherSection>
  /** Optional subtitle resolver per item (falls back to `item.subtitle`). */
  getItemSubtitle?: (item: TabStripItem) => ReactNode
  /** Optional deduplicated subtitle resolver used when grouped rendering is active (falls back to `getItemSubtitle`). */
  getGroupedItemSubtitle?: (item: TabStripItem) => ReactNode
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
  /** Optional portal mount container (e.g. host shell so shell-level touch gestures bubble cleanly). */
  portalContainer?: HTMLElement | null
  /** Optional Radix `DialogContent` close focus hook (call `event.preventDefault()` to manage focus manually). */
  onCloseAutoFocus?: (event: Event) => void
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
  modes,
  activeMode,
  onModeChange,
  swipeModes = true,
  customBody,
  items,
  activeKey,
  onActivate,
  onClose,
  onPin,
  headerActions,
  menuItems,
  groups,
  groupThreshold = 4,
  extraSections,
  getItemSubtitle,
  getGroupedItemSubtitle,
  searchThreshold = 6,
  searchPlaceholder,
  emptyText,
  labels,
  inline,
  portalContainer,
  onCloseAutoFocus,
  className,
}: TabSwitcherDialogProps): ReactNode {
  const t = useUiTranslator()
  const baseId = useId()
  const listboxId = `${baseId}-list`
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const assignContentRef = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node
    setContentEl(node)
  }, [])
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const [query, setQuery] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const activeRowNodeRef = useRef<HTMLDivElement | null>(null)
  const scrolledActiveOnOpenRef = useRef(false)
  const openScrollRafRef = useRef<number | null>(null)

  const scheduleCenterActiveRow = (node: HTMLDivElement): void => {
    scrolledActiveOnOpenRef.current = true
    if (typeof requestAnimationFrame === 'function') {
      if (openScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(openScrollRafRef.current)
      }
      openScrollRafRef.current = requestAnimationFrame(() => {
        openScrollRafRef.current = null
        if (node.isConnected) {
          node.scrollIntoView?.({ block: 'center' })
        }
      })
    } else if (node.isConnected) {
      node.scrollIntoView?.({ block: 'center' })
    }
  }

  useEffect(() => {
    if (!open) {
      setQuery('')
      setMenuOpen(false)
      scrolledActiveOnOpenRef.current = false
      if (openScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(openScrollRafRef.current)
        openScrollRafRef.current = null
      }
      return
    }
    if (!scrolledActiveOnOpenRef.current && activeRowNodeRef.current !== null) {
      scheduleCenterActiveRow(activeRowNodeRef.current)
    }
    return () => {
      if (openScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(openScrollRafRef.current)
        openScrollRafRef.current = null
      }
    }
  }, [open])

  // Dismiss on browser back/forward or hash navigation without manipulating history.
  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const handleNavigate = (): void => {
      setMenuOpen(false)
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
  const hasModes = modes !== undefined && modes.length >= 2
  const hasCustomBody = customBody !== undefined
  const resolvedModesAriaLabel =
    labels?.modesAriaLabel ??
    (typeof resolvedTitle === 'string' && resolvedTitle.trim() !== ''
      ? resolvedTitle
      : t(uiCopy.openTabs))
  const resolvedActiveMode =
    hasModes && activeMode !== undefined
      ? modes.some((mode) => mode.id === activeMode)
        ? activeMode
        : modes[0]?.id
      : undefined
  const modeItems = useMemo<ReadonlyArray<SegmentedControlItem<string>>>(() => {
    if (!hasModes) return []
    return modes.map((mode) => ({
      value: mode.id,
      label: <span className="helmx-tab-switcher-mode-label">{mode.label}</span>,
      title: mode.statusLabel,
      ariaLabel: mode.ariaLabel,
      badge:
        mode.statusTone !== undefined || mode.count !== undefined ? (
          <>
            {mode.statusTone !== undefined && (
              <StatusLight
                tone={mode.statusTone}
                size="sm"
                decorative
                title={mode.statusLabel}
              />
            )}
            {mode.count !== undefined && <TabCount>{mode.count}</TabCount>}
          </>
        ) : undefined,
    }))
  }, [hasModes, modes])
  const modeIds = useMemo(
    () => (hasModes ? modes.map((mode) => mode.id) : []),
    [hasModes, modes],
  )
  useTabSwipe(contentEl, {
    items: modeIds,
    value: resolvedActiveMode ?? modes?.[0]?.id,
    onValueChange: onModeChange,
    enabled: open && swipeModes && hasModes && onModeChange !== undefined && !menuOpen,
  })
  const closeLabel = labels?.close ?? t(uiCopy.close)
  const moreActionsLabel = labels?.moreActions ?? t(uiCopy.tabActions)
  const closeTabLabel = labels?.closeTab ?? closeLabel
  const closeGroupLabel = labels?.closeGroup ?? t(uiCopy.closeGroup)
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
  const showSearch = !hasCustomBody && totalCount >= searchThreshold

  const normalizedQuery = showSearch ? query.trim().toLowerCase() : ''
  const isSearching = normalizedQuery !== ''

  const { isGrouped, groupedSections, entries } = useMemo(() => {
    const resolvePlainSubtitle = (item: TabStripItem): ReactNode =>
      getItemSubtitle !== undefined ? getItemSubtitle(item) : item.subtitle
    const resolveGroupedSubtitle = (item: TabStripItem): ReactNode =>
      getGroupedItemSubtitle !== undefined
        ? getGroupedItemSubtitle(item)
        : resolvePlainSubtitle(item)

    const rawGroups = buildTabDisplayGroups(items, groups, groupThreshold, {
      preserveItemOrder: true,
      makeUngrouped: (leftover) => ({
        id: '__ungrouped',
        label: resolvedTitle ? String(resolvedTitle) : t(uiCopy.openTabs),
        itemKeys: leftover.map((i) => i.key),
      }),
    })

    if (rawGroups.length >= 2) {
      const flat: Array<{ item: TabStripItem; subtitle: ReactNode }> = []
      const sections: Array<{
        group: TabSwitcherGroup
        entries: Array<{ item: TabStripItem; subtitle: ReactNode }>
        startIndex: number
        closableCount: number
      }> = []

      for (const { group, items: groupItems } of rawGroups) {
        const closableCount = groupItems.filter((item) => item.fixed !== true).length
        const matchedEntries: Array<{ item: TabStripItem; subtitle: ReactNode }> = []
        for (const item of groupItems) {
          const plainSub = resolvePlainSubtitle(item)
          const displaySub = resolveGroupedSubtitle(item)
          if (
            normalizedQuery === '' ||
            matchesQuery(item, plainSub, normalizedQuery) ||
            matchesQuery(item, displaySub, normalizedQuery)
          ) {
            matchedEntries.push({ item, subtitle: displaySub })
          }
        }
        if (matchedEntries.length > 0) {
          sections.push({
            group,
            entries: matchedEntries,
            startIndex: flat.length,
            closableCount,
          })
          flat.push(...matchedEntries)
        }
      }

      return { isGrouped: true, groupedSections: sections, entries: flat }
    }

    const next: Array<{ item: TabStripItem; subtitle: ReactNode }> = []
    for (const item of items) {
      const subtitle = resolvePlainSubtitle(item)
      if (normalizedQuery === '' || matchesQuery(item, subtitle, normalizedQuery)) {
        next.push({ item, subtitle })
      }
    }
    return {
      isGrouped: false,
      groupedSections: [] as Array<{
        group: TabSwitcherGroup
        entries: Array<{ item: TabStripItem; subtitle: ReactNode }>
        startIndex: number
        closableCount: number
      }>,
      entries: next,
    }
  }, [
    items,
    groups,
    groupThreshold,
    getItemSubtitle,
    getGroupedItemSubtitle,
    normalizedQuery,
    resolvedTitle,
    t,
  ])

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
    enabled: open && !hasCustomBody,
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
    if (!open || hasCustomBody) return
    listNav.setActiveIndex(initialIndex)
  }, [open, hasCustomBody, query, initialIndex, listNav.setActiveIndex])

  const getOptionId = (index: number): string => `${baseId}-opt-${index}`
  const activeOptionId =
    listNav.activeIndex >= 0 && listNav.activeIndex < totalVisibleCount
      ? getOptionId(listNav.activeIndex)
      : undefined

  const handleContentKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (hasCustomBody) return
    if (event.defaultPrevented || isImeComposingEvent(event)) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const target = event.target
    const isSearchInput =
      searchInputRef.current !== null && target === searchInputRef.current
    const isContainer = target === contentRef.current
    const isInsideList =
      target instanceof Element && target.closest('.helmx-tab-switcher-list') !== null
    if (!isSearchInput && !isContainer && !isInsideList) return

    const isSecondaryRowAction =
      target instanceof Element &&
      target.closest(
        '.helmx-tab-switcher-close, .helmx-tab-switcher-action-btn, .helmx-tab-switcher-group-dir-btn, .helmx-tab-switcher-group-close',
      ) !== null

    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      listNav.onKeyDown(event)
      return
    }

    if (event.key === 'Enter' && !isSecondaryRowAction) {
      listNav.onKeyDown(event)
      return
    }

    if (
      (event.key === 'Delete' || event.key === 'Backspace') &&
      onClose !== undefined &&
      !isSecondaryRowAction &&
      (!isSearchInput || query === '')
    ) {
      const highlighted =
        listNav.activeIndex >= 0 && listNav.activeIndex < entries.length
          ? entries[listNav.activeIndex]
          : undefined
      if (highlighted !== undefined && highlighted.item.fixed !== true) {
        event.preventDefault()
        onClose(highlighted.item.key)
      }
    }
  }

  const hasHeaderActions = hasRenderable(headerActions)
  const hasMenuItems = hasRenderableMenuItems(menuItems)
  const countLabel = labels?.openTabsCount
    ? labels.openTabsCount(items.length)
    : String(items.length)

  const hasAnyClosable = onClose !== undefined && items.some((entry) => entry.fixed !== true)

  const renderTabRow = (
    item: TabStripItem,
    subtitle: ReactNode,
    index: number,
  ): ReactNode => {
    const isActive = item.key === activeKey
    const isHighlighted = index === listNav.activeIndex
    const isFixed = item.fixed === true
    const isPreview = item.preview === true
    const isDirty = item.dirty === true
    const hasIndicator = item.statusTone !== undefined || isDirty
    const canPin = !isFixed && isPreview && onPin !== undefined
    const closable = !isFixed && onClose !== undefined
    const hasSubtitle = hasRenderable(subtitle)

    const listItemRef = listNav.getItemRef(index)
    const setRowRef = (node: HTMLDivElement | null): void => {
      listItemRef(node)
      if (isActive) {
        activeRowNodeRef.current = node
        if (node !== null && open && !scrolledActiveOnOpenRef.current) {
          scheduleCenterActiveRow(node)
        }
      }
    }

    return (
      <div
        key={item.key}
        id={getOptionId(index)}
        ref={setRowRef}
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
          {item.icon !== undefined && (
            <span className="helmx-tab-switcher-leading">
              <span className="helmx-tab-switcher-icon" aria-hidden="true">
                <HelmxIcon name={item.icon} size={15} />
              </span>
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
            </span>
            {hasSubtitle && <span className="helmx-tab-switcher-subtitle">{subtitle}</span>}
          </span>
          {/* 当前标签只靠行高亮 + aria-current 表达，右侧不再叠加对勾。 */}
        </button>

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

        {hasIndicator && (
          <span
            className="helmx-tab-switcher-trailing"
            onClick={() => {
              onActivate(item.key)
              onOpenChange(false)
            }}
          >
            <TabIndicatorSlot
              statusTone={item.statusTone}
              statusLabel={item.statusLabel}
              statusClassName="helmx-tab-switcher-status"
              dirty={isDirty}
              dirtyClassName="helmx-tab-switcher-dirty"
            />
          </span>
        )}

        {hasAnyClosable && (
          <div className="helmx-tab-switcher-row-actions">
            {closable ? (
              <IconButton
                icon="x"
                size="sm"
                variant="ghost"
                label={`${closeTabLabel} ${item.label}`}
                className="helmx-tab-switcher-close"
                onClick={() => onClose(item.key)}
              />
            ) : (
              <span className="helmx-tab-switcher-close-placeholder" aria-hidden="true" />
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <Dialog open={open} inline={inline} onOpenChange={onOpenChange}>
      <DialogPortal inline={inline} container={portalContainer ?? undefined}>
        <DialogOverlay className="helmx-modal-backdrop helmx-tab-switcher-backdrop">
          <DialogContent
            ref={assignContentRef}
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
            onCloseAutoFocus={onCloseAutoFocus}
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
                {hasModes ? (
                  <>
                    <DialogTitle className="sr-only">{resolvedTitle}</DialogTitle>
                    <SegmentedControl
                      size="sm"
                      value={resolvedActiveMode}
                      defaultValue={activeMode === undefined ? modes[0]?.id : undefined}
                      onValueChange={onModeChange}
                      aria-label={resolvedModesAriaLabel}
                      className="helmx-tab-switcher-modes"
                      items={modeItems}
                    />
                  </>
                ) : (
                  <>
                    <DialogTitle className="helmx-modal-title helmx-tab-switcher-title">
                      {resolvedTitle}
                    </DialogTitle>
                    <span className="helmx-tab-switcher-count tabular-nums">{countLabel}</span>
                  </>
                )}
              </div>
              <div className="helmx-tab-switcher-header-actions">
                {hasHeaderActions && headerActions}
                {hasMenuItems && (
                  <DropdownMenu open={open && menuOpen} onOpenChange={setMenuOpen}>
                    <DropdownMenuTrigger asChild>
                      <IconButton
                        icon="more-horizontal"
                        size="sm"
                        variant="ghost"
                        label={moreActionsLabel}
                        className="helmx-tab-switcher-more-btn"
                      />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      portalled
                      inline={inline}
                      align="end"
                      sideOffset={4}
                      className="helmx-tab-switcher-menu"
                    >
                      {menuItems}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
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
                  inputRole="combobox"
                  ariaAutocomplete="list"
                  ariaExpanded={open}
                  ariaControls={listboxId}
                  ariaActiveDescendant={activeOptionId}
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

            <div id={hasCustomBody ? undefined : listboxId} className="helmx-tab-switcher-body">
              {hasCustomBody ? (
                customBody
              ) : entries.length === 0 && filteredExtraSections.length === 0 ? (
                <EmptyState
                  compact
                  title={totalCount === 0 ? resolvedEmptyText : resolvedNoResultsText}
                />
              ) : (
                <>
                  {entries.length > 0 && isGrouped && (
                    <div className="helmx-tab-switcher-groups">
                      {groupedSections.map((section) => {
                        const showDirectory =
                          section.group.onOpenDirectory !== undefined &&
                          section.group.directoryLabel !== undefined &&
                          section.group.directoryLabel.trim() !== ''
                        const showCloseGroup =
                          !isSearching &&
                          section.group.onCloseGroup !== undefined &&
                          section.closableCount >= 2

                        return (
                          <div
                            key={section.group.id}
                            className="helmx-tab-switcher-group"
                            data-group-id={section.group.id}
                          >
                            <div className="helmx-tab-switcher-group-header">
                              <span className="helmx-tab-switcher-group-heading">
                                {section.group.icon !== undefined && (
                                  <span
                                    className="helmx-tab-switcher-group-icon"
                                    aria-hidden="true"
                                  >
                                    <HelmxIcon name={section.group.icon} size={12} />
                                  </span>
                                )}
                                <span className="helmx-tab-switcher-group-label">
                                  {section.group.label}
                                </span>
                                <span className="helmx-tab-switcher-group-count tabular-nums">
                                  {section.entries.length}
                                </span>
                              </span>
                              {(showDirectory || showCloseGroup) && (
                                <span className="helmx-tab-switcher-group-actions">
                                  {showDirectory && (
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      className="helmx-tab-switcher-group-dir-btn"
                                      onClick={() => {
                                        section.group.onOpenDirectory?.()
                                        onOpenChange(false)
                                      }}
                                    >
                                      {section.group.directoryLabel}
                                    </Button>
                                  )}
                                  {showCloseGroup && (
                                    <IconButton
                                      icon="x"
                                      size="xs"
                                      variant="ghost"
                                      label={`${closeGroupLabel} ${section.group.label}`}
                                      className="helmx-tab-switcher-group-close"
                                      onClick={() => section.group.onCloseGroup?.()}
                                    />
                                  )}
                                </span>
                              )}
                            </div>
                            <div role="list" className="helmx-tab-switcher-list">
                              {section.entries.map(({ item, subtitle }, localIndex) =>
                                renderTabRow(item, subtitle, section.startIndex + localIndex),
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {entries.length > 0 && !isGrouped && (
                    <div role="list" className="helmx-tab-switcher-list">
                      {entries.map(({ item, subtitle }, index) =>
                        renderTabRow(item, subtitle, index),
                      )}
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
                              id={getOptionId(flatIndex)}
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
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  )
}
