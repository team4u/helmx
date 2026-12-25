/** Reusable `<TabSwitcherDialog>` primitive (`@helmx/ui`). */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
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
import { Dialog, DialogTitle } from './Dialog.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from './DropdownMenu.js'
import { MobileSheet } from './MobileSheet.js'
import { EmptyState } from './FeedbackPrimitives.js'
import { SearchBox } from './SearchBox.js'
import { StatusLight } from './StatusLight.js'
import type { StatusLightTone } from './status-light-model.js'
import { SegmentedControl, TabCount } from './Tabs.js'
import { TabIndicatorSlot } from './TabIndicatorSlot.js'
import {
  buildTabDisplayGroups,
  hasRenderableMenuItems,
  isMobileOrCoarseViewport,
  useNavigationDismiss,
} from './tab-group-model.js'
import type { TabStripItem } from './tab-strip-model.js'
import { isImeComposingEvent, type SegmentedControlItem } from './primitive-helpers.js'
import { useTabSwipe } from './use-horizontal-swipe.js'
import { VirtualRows } from './VirtualRows.js'
import { useListKeyboardNav } from './roving-nav.js'

export type TabSwitcherItem = TabStripItem

export interface TabSwitcherModeTab {
  readonly id: string
  readonly label: ReactNode
  readonly count?: number
  readonly statusTone?: StatusLightTone
  readonly statusLabel?: string
  readonly ariaLabel?: string
}

export interface TabSwitcherActionItem {
  key: string
  label: string
  icon?: HelmxIconName
  title?: string
  subtitle?: ReactNode
  trailing?: ReactNode
}

export interface TabSwitcherGroup {
  id: string
  label: string
  icon?: HelmxIconName
  itemKeys: ReadonlyArray<string>
  directoryLabel?: string
  onOpenDirectory?: () => void
  onCloseGroup?: () => void
  actions?: ReactNode
}

export interface TabSwitcherSection { label: string; items: ReadonlyArray<TabSwitcherActionItem>; onSelect: (key: string) => void }

export interface TabSwitcherDialogLabels {
  title?: string
  close?: string
  moreActions?: string
  closeTab?: string
  pin?: string
  closeGroup?: string
  searchPlaceholder?: string
  searchAriaLabel?: string
  emptyText?: string
  noResultsText?: string
  openTabsCount?: (count: number) => string
  modesAriaLabel?: string
}

export interface TabSwitcherDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title?: ReactNode
  modes?: ReadonlyArray<TabSwitcherModeTab>
  activeMode?: string
  onModeChange?: (modeId: string) => void
  swipeModes?: boolean
  customBody?: ReactNode
  /** 标题前的 leading 动作槽（如移动端活动入口）。 */
  leadingActions?: ReactNode
  /** 标题与计数仅保留给读屏（`sr-only`），视觉上只留 leadingActions。 */
  hideTitle?: boolean
  items: ReadonlyArray<TabStripItem>
  renderItemAction?: (key: string) => ReactNode
  activeKey: string
  onActivate: (key: string) => void
  onClose?: (key: string) => void
  onPin?: (key: string) => void
  headerActions?: ReactNode
  menuItems?: ReactNode
  groups?: ReadonlyArray<TabSwitcherGroup>
  groupThreshold?: number
  showSingleGroup?: boolean
  extraSections?: ReadonlyArray<TabSwitcherSection>
  getItemSubtitle?: (item: TabStripItem) => ReactNode
  getGroupedItemSubtitle?: (item: TabStripItem) => ReactNode
  virtualize?: boolean
  searchThreshold?: number
  searchPlaceholder?: string
  emptyText?: string
  labels?: TabSwitcherDialogLabels
  inline?: boolean
  portalContainer?: HTMLElement | null
  onCloseAutoFocus?: (event: Event) => void
  className?: string
}

const SECONDARY_ACTION_SEL =
  '.helmx-tab-switcher-close, .helmx-tab-switcher-action-btn, .helmx-tab-switcher-group-dir-btn, .helmx-tab-switcher-group-close'
const matchesFields = (q: string, ...fields: ReadonlyArray<unknown>): boolean =>
  fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(q))

function SwitcherRowButton({
  icon, label, title, preview, active, subtitle, trailing, onClick,
}: {
  icon?: HelmxIconName; label: string; title?: string; preview?: boolean; active?: boolean; subtitle?: ReactNode; trailing?: ReactNode; onClick: () => void
}): ReactNode {
  return (
    <button type="button" className="helmx-tab-switcher-item" aria-current={active ? 'true' : undefined} title={title ?? label} onClick={onClick}>
      {icon !== undefined && (
        <span className="helmx-tab-switcher-leading">
          <span className="helmx-tab-switcher-icon" aria-hidden="true"><HelmxIcon name={icon} size={15} /></span>
        </span>
      )}
      <span className="helmx-tab-switcher-text">
        <span className="helmx-tab-switcher-title-line">
          <span className={joinClass('helmx-tab-switcher-label', preview ? 'is-preview' : undefined)}>{label}</span>
        </span>
        {hasRenderable(subtitle) && <span className="helmx-tab-switcher-subtitle">{subtitle}</span>}
      </span>
      {hasRenderable(trailing) && <span className="helmx-tab-switcher-trailing">{trailing}</span>}
    </button>
  )
}

export function TabSwitcherDialog({
  open, onOpenChange, title, modes, activeMode, onModeChange, swipeModes = true, customBody, leadingActions, hideTitle = false, items, renderItemAction, activeKey,
  onActivate, onClose, onPin, headerActions, menuItems, groups, groupThreshold = 4, showSingleGroup = false, extraSections,
  getItemSubtitle, getGroupedItemSubtitle, virtualize = false, searchThreshold = 6, searchPlaceholder, emptyText, labels,
  inline, portalContainer, onCloseAutoFocus, className,
}: TabSwitcherDialogProps): ReactNode {
  const t = useUiTranslator()
  const baseId = useId()
  const listboxId = `${baseId}-list`
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const assignContentRef = useCallback((node: HTMLDivElement | null) => { contentRef.current = node; setContentEl(node) }, [])
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const activeRowRef = useRef<HTMLDivElement | null>(null)
  const scrolledOnOpenRef = useRef(false)
  const scrollRafRef = useRef<number | null>(null)
  const [queries, setQueries] = useState<ReadonlyMap<string, string>>(() => new Map())
  const positions = useRef(new Map<string, number>())
  const hasModes = Boolean(modes && modes.length >= 2)
  const hasCustomBody = customBody !== undefined
  const resolvedActiveMode =
    hasModes && activeMode !== undefined ? (modes!.some((m) => m.id === activeMode) ? activeMode : modes![0]?.id) : undefined

  const mode = resolvedActiveMode ?? ''
  const query = queries.get(mode) ?? ''
  const setQuery = (value: string) => setQueries((prev) => new Map(prev).set(mode, value))
  // Keep the filter and reading position local to each mode for this opening.
  const switchMode = onModeChange && ((next: string) => {
    if (next === mode) return
    const body = contentRef.current?.querySelector('.helmx-mobile-sheet-body')
    if (body) positions.current.set(mode, body.scrollTop)
    onModeChange(next)
  })
  useLayoutEffect(() => {
    if (!open) { positions.current.clear(); return }
    const body = contentRef.current?.querySelector('.helmx-mobile-sheet-body')
    if (body && mode) body.scrollTop = positions.current.get(mode) ?? 0
  }, [open, mode])
  const [menuOpen, setMenuOpen] = useState(false)

  const cancelScroll = (): void => {
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
  }

  const centerActiveRow = (node: HTMLDivElement): void => {
    scrolledOnOpenRef.current = true
    if (typeof requestAnimationFrame === 'function') {
      cancelScroll()
      scrollRafRef.current = requestAnimationFrame(() => { scrollRafRef.current = null; if (node.isConnected) node.scrollIntoView?.({ block: 'center' }) })
    } else if (node.isConnected) node.scrollIntoView?.({ block: 'center' })
  }

  useEffect(() => {
    if (!open) { setQueries((prev) => prev.size ? new Map() : prev); setMenuOpen(false); scrolledOnOpenRef.current = false; cancelScroll(); return }
    if (!scrolledOnOpenRef.current && activeRowRef.current) centerActiveRow(activeRowRef.current)
    return cancelScroll
  }, [open])

  useNavigationDismiss(open, () => { setMenuOpen(false); onOpenChange(false) })

  const resolvedTitle = hasRenderable(title) ? title : (labels?.title ?? t(uiCopy.openTabs))
  const modeItems = useMemo<ReadonlyArray<SegmentedControlItem<string>>>(
    () =>
      hasModes
        ? modes!.map((m) => ({
            value: m.id,
            label: <span className="helmx-tab-switcher-mode-label">{m.label}</span>,
            title: m.statusLabel,
            ariaLabel: m.ariaLabel,
            badge:
              m.statusTone !== undefined || m.count !== undefined ? (
                <>
                  {m.statusTone !== undefined && <StatusLight tone={m.statusTone} size="sm" decorative title={m.statusLabel} />}
                  {m.count !== undefined && <TabCount>{m.count}</TabCount>}
                </>
              ) : undefined,
          }))
        : [],
    [hasModes, modes],
  )

  const modeIds = useMemo(() => (hasModes ? modes!.map((m) => m.id) : []), [hasModes, modes])
  useTabSwipe(contentEl, {
    items: modeIds, value: resolvedActiveMode ?? modes?.[0]?.id, onValueChange: switchMode,
    enabled: open && swipeModes && hasModes && onModeChange !== undefined && !menuOpen,
  })

  const closeLabel = labels?.close ?? t(uiCopy.close)
  const closeTabLabel = labels?.closeTab ?? closeLabel
  const closeGroupLabel = labels?.closeGroup ?? t(uiCopy.closeGroup)
  const pinLabel = labels?.pin ?? t(uiCopy.keepTabOpen)
  const resolvedSearchPlaceholder = searchPlaceholder ?? labels?.searchPlaceholder ?? t(uiCopy.searchTabs)

  const totalCount = useMemo(
    () => items.length + (extraSections?.reduce((acc, s) => acc + s.items.length, 0) ?? 0),
    [items.length, extraSections],
  )
  const showSearch = !hasCustomBody && totalCount >= searchThreshold
  const normalizedQuery = showSearch ? query.trim().toLowerCase() : ''

  const { isGrouped, groupedSections, entries } = useMemo(() => {
    const plainSub = (i: TabStripItem): ReactNode => (getItemSubtitle ? getItemSubtitle(i) : i.subtitle)
    const groupedSub = (i: TabStripItem): ReactNode => (getGroupedItemSubtitle ? getGroupedItemSubtitle(i) : plainSub(i))
    const filterItems = (list: ReadonlyArray<TabStripItem>, grouped: boolean) =>
      list.flatMap((item) => {
        const p = plainSub(item)
        const sub = grouped ? groupedSub(item) : p
        return !normalizedQuery || matchesFields(normalizedQuery, item.label, item.title, item.subtitle, p, sub) ? [{ item, subtitle: sub }] : []
      })

    const rawGroups = buildTabDisplayGroups(items, groups, groupThreshold, {
      preserveItemOrder: true, allowSingleGroup: showSingleGroup,
      makeUngrouped: (leftover) => ({ id: '__ungrouped', label: resolvedTitle ? String(resolvedTitle) : t(uiCopy.openTabs), itemKeys: leftover.map((i) => i.key) }),
    })
    if (!rawGroups.length) return { isGrouped: false, groupedSections: [], entries: filterItems(items, false) }

    const flat: Array<{ item: TabStripItem; subtitle: ReactNode }> = []
    const sections: Array<{ group: TabSwitcherGroup; entries: Array<{ item: TabStripItem; subtitle: ReactNode }>; startIndex: number; closableCount: number }> = []
    for (const { group, items: groupItems } of rawGroups) {
      const matched = filterItems(groupItems, true)
      if (matched.length > 0) {
        sections.push({ group, entries: matched, startIndex: flat.length, closableCount: groupItems.filter((i) => !i.fixed).length })
        flat.push(...matched)
      }
    }
    return { isGrouped: true, groupedSections: sections, entries: flat }
  }, [items, groups, groupThreshold, showSingleGroup, getItemSubtitle, getGroupedItemSubtitle, normalizedQuery, resolvedTitle, t])

  const filteredExtraSections = useMemo(() => {
    if (!extraSections?.length) return []
    let offset = entries.length
    return extraSections.flatMap((section) => {
      const matched = !normalizedQuery ? section.items : section.items.filter((i) => matchesFields(normalizedQuery, i.label, i.title, i.subtitle))
      if (matched.length === 0) return []
      const startIndex = offset
      offset += matched.length
      return [{ label: section.label, onSelect: section.onSelect, items: matched, startIndex }]
    })
  }, [extraSections, normalizedQuery, entries.length])

  const totalVisibleCount = entries.length + filteredExtraSections.reduce((acc, s) => acc + s.items.length, 0)
  const initialIndex = useMemo(() => {
    if (totalVisibleCount === 0) return -1
    const activeIdx = entries.findIndex((e) => e.item.key === activeKey)
    return activeIdx !== -1 ? activeIdx : 0
  }, [entries, activeKey, totalVisibleCount])

  const listNav = useListKeyboardNav({
    count: totalVisibleCount,
    initialIndex,
    enabled: open && !hasCustomBody,
    onSelect: (index) => {
      if (index < entries.length) {
        if (entries[index]) { onActivate(entries[index]!.item.key); onOpenChange(false) }
        return
      }
      for (const s of filteredExtraSections) {
        const local = index - s.startIndex
        if (local >= 0 && local < s.items.length) { s.onSelect(s.items[local]!.key); onOpenChange(false); return }
      }
    },
  })

  useEffect(() => { if (open && !hasCustomBody) listNav.setActiveIndex(initialIndex) }, [open, hasCustomBody, query, initialIndex, listNav.setActiveIndex])

  const getOptionId = (index: number): string => `${baseId}-opt-${index}`
  const activeOptionId = listNav.activeIndex >= 0 && listNav.activeIndex < totalVisibleCount ? getOptionId(listNav.activeIndex) : undefined

  const handleContentKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (hasCustomBody || event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const { target, key } = event
    const isSearchInput = searchInputRef.current !== null && target === searchInputRef.current
    const isInsideList = target instanceof Element && target.closest('.helmx-tab-switcher-list') !== null
    if (!isSearchInput && target !== contentRef.current && !isInsideList) return

    const isSecondaryAction = target instanceof Element && target.closest(SECONDARY_ACTION_SEL) !== null
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End' || (key === 'Enter' && !isSecondaryAction)) {
      listNav.onKeyDown(event)
      return
    }
    if ((key === 'Delete' || key === 'Backspace') && onClose && !isSecondaryAction && (!isSearchInput || query === '')) {
      const highlighted = entries[listNav.activeIndex]
      if (highlighted && !highlighted.item.fixed) { event.preventDefault(); onClose(highlighted.item.key) }
    }
  }

  const hasAnyClosable = Boolean(onClose && items.some((entry) => !entry.fixed))

  const virtual = virtualize && entries.length > 60
  const renderTabRow = (list: typeof entries, start: number, localIndex: number): ReactNode => {
    const { item, subtitle } = list[localIndex]!
    const index = start + localIndex
    const isActive = item.key === activeKey
    const isHighlighted = index === listNav.activeIndex
    const isFixed = item.fixed === true
    const isPreview = item.preview === true
    const isDirty = item.dirty === true
    const listItemRef = listNav.getItemRef(index)
    const activateAndClose = (): void => { onActivate(item.key); onOpenChange(false) }

    return (
      <div
        key={item.key} id={getOptionId(index)} role="listitem"
        aria-posinset={virtual ? localIndex + 1 : undefined} aria-setsize={virtual ? list.length : undefined}
        ref={(node) => {
          listItemRef(node)
          if (isActive) { activeRowRef.current = node; if (node && open && !scrolledOnOpenRef.current) centerActiveRow(node) }
        }}
        className={joinClass('helmx-tab-switcher-row', isActive ? 'is-active' : undefined, isHighlighted ? 'is-highlighted' : undefined)}
        data-tab-key={item.key} data-active={isActive ? 'true' : undefined} data-highlighted={isHighlighted ? 'true' : undefined}
        data-preview={isPreview ? 'true' : undefined} data-dirty={isDirty ? 'true' : undefined}
        onMouseEnter={(e) => listNav.hoverIndex(index, e)}
      >
        <SwitcherRowButton icon={item.icon} label={item.label} title={item.title} preview={isPreview} active={isActive} subtitle={subtitle} onClick={activateAndClose} />
        {!isFixed && isPreview && onPin && (
          <IconButton icon="check" size="sm" variant="ghost" label={`${pinLabel} ${item.label}`} className="helmx-tab-switcher-action-btn" onClick={() => onPin(item.key)} />
        )}
        {(item.statusTone !== undefined || isDirty) && (
          <span className="helmx-tab-switcher-trailing" onClick={activateAndClose}>
            <TabIndicatorSlot statusTone={item.statusTone} statusLabel={item.statusLabel} statusClassName="helmx-tab-switcher-status" dirty={isDirty} dirtyClassName="helmx-tab-switcher-dirty" />
          </span>
        )}
        {renderItemAction?.(item.key)}
        {hasAnyClosable && (
          <div className="helmx-tab-switcher-row-actions">
            {!isFixed && onClose ? (
              <IconButton icon="x" size="sm" variant="ghost" label={`${closeTabLabel} ${item.label}`} className="helmx-tab-switcher-close" onClick={() => onClose(item.key)} />
            ) : (
              <span className="helmx-tab-switcher-close-placeholder" aria-hidden="true" />
            )}
          </div>
        )}
      </div>
    )
  }

  const renderEntries = (list: typeof entries, start: number) => {
    const renderRow = (i: number) => renderTabRow(list, start, i)
    if (!virtual) return list.map((_, i) => renderRow(i))
    return <VirtualRows count={list.length} threshold={0} gap={2} getKey={(i) => list[i]!.item.key}
      estimateSize={() => 45} pinnedIndices={[listNav.activeIndex - start]}
      renderRow={renderRow} />
  }

  return (
    <Dialog open={open} inline={inline} onOpenChange={onOpenChange}>
      <MobileSheet
        inline={inline}
        portalContainer={portalContainer}
        ref={assignContentRef}
        className={joinClass('helmx-tab-switcher', className)} data-mode={resolvedActiveMode}
        closeLabel={closeLabel}
        bodyId={hasCustomBody ? undefined : listboxId}
        onKeyDown={handleContentKeyDown}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          if (showSearch && !isMobileOrCoarseViewport() && searchInputRef.current) searchInputRef.current.focus({ preventScroll: true })
          else contentRef.current?.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(event) => {
          if (showSearch && query !== '' && typeof document !== 'undefined' && document.activeElement === searchInputRef.current) {
            event.preventDefault()
            setQuery('')
          }
        }}
        heading={
          <>
            {hasRenderable(leadingActions) && <span className="helmx-tab-switcher-leading">{leadingActions}</span>}
            {hasModes ? (
              <>
                <DialogTitle className="sr-only">{resolvedTitle}</DialogTitle>
                <SegmentedControl
                  size="sm" value={resolvedActiveMode} defaultValue={activeMode === undefined ? modes![0]?.id : undefined}
                  onValueChange={switchMode}
                  aria-label={labels?.modesAriaLabel ?? (typeof resolvedTitle === 'string' && resolvedTitle.trim() ? resolvedTitle : t(uiCopy.openTabs))}
                  className="helmx-tab-switcher-modes" items={modeItems}
                />
              </>
            ) : (
              <>
                <DialogTitle className={joinClass('helmx-tab-switcher-title', hideTitle ? 'sr-only' : 'helmx-modal-title')}>{resolvedTitle}</DialogTitle>
                <span className={joinClass('helmx-tab-switcher-count', 'tabular-nums', hideTitle ? 'sr-only' : undefined)}>{labels?.openTabsCount ? labels.openTabsCount(items.length) : String(items.length)}</span>
              </>
            )}
          </>
        }
        headerActions={
          <>
            {hasRenderable(headerActions) && headerActions}
            {hasRenderableMenuItems(menuItems) && (
              <DropdownMenu open={open && menuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <IconButton icon="more-horizontal" size="sm" variant="ghost" label={labels?.moreActions ?? t(uiCopy.tabActions)} className="helmx-tab-switcher-more-btn" />
                </DropdownMenuTrigger>
                <DropdownMenuContent portalled inline={inline} align="end" sideOffset={4} className="helmx-tab-switcher-menu">{menuItems}</DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        }
        beforeBody={showSearch && (
          <div className="helmx-tab-switcher-search">
            <SearchBox
              value={query} onChange={setQuery} surface="frameless" size="md" clearOnEscape={false}
              inputRole="combobox" ariaAutocomplete="list" ariaExpanded={open} ariaControls={listboxId} ariaActiveDescendant={activeOptionId}
              inputRef={searchInputRef} placeholder={resolvedSearchPlaceholder} ariaLabel={labels?.searchAriaLabel ?? resolvedSearchPlaceholder}
              onCleared={() => { if (!isMobileOrCoarseViewport()) searchInputRef.current?.focus({ preventScroll: true }) }}
            />
          </div>
        )}
      >
        {hasCustomBody ? customBody : entries.length === 0 && filteredExtraSections.length === 0 ? (
          <EmptyState compact title={totalCount === 0 ? (emptyText ?? labels?.emptyText ?? t(uiCopy.noOpenTabs)) : (labels?.noResultsText ?? t(uiCopy.noMatchingTabs))} />
        ) : (
          <>
            {entries.length > 0 && isGrouped && (
              <div className="helmx-tab-switcher-groups">
                {groupedSections.map((section) => {
                  const showDirectory = Boolean(section.group.onOpenDirectory && section.group.directoryLabel?.trim())
                  const showCloseGroup = !normalizedQuery && section.group.onCloseGroup !== undefined && section.closableCount >= 2
                  return (
                    <div key={section.group.id} className="helmx-tab-switcher-group" data-group-id={section.group.id}>
                      <div className="helmx-tab-switcher-group-header">
                        <span className="helmx-tab-switcher-group-heading">
                          {section.group.icon !== undefined && (
                            <span className="helmx-tab-switcher-group-icon" aria-hidden="true"><HelmxIcon name={section.group.icon} size={12} /></span>
                          )}
                          <span className="helmx-tab-switcher-group-label">{section.group.label}</span>
                          <span className="helmx-tab-switcher-group-count tabular-nums">{section.entries.length}</span>
                        </span>
                        {(showDirectory || showCloseGroup || section.group.actions) && (
                          <span className="helmx-tab-switcher-group-actions">
                            {section.group.actions}
                            {showDirectory && (
                              <Button variant="ghost" size="xs" className="helmx-tab-switcher-group-dir-btn" onClick={() => { section.group.onOpenDirectory?.(); onOpenChange(false) }}>
                                {section.group.directoryLabel}
                              </Button>
                            )}
                            {showCloseGroup && (
                              <IconButton icon="x" size="xs" variant="ghost" label={`${closeGroupLabel} ${section.group.label}`} className="helmx-tab-switcher-group-close" onClick={() => section.group.onCloseGroup?.()} />
                            )}
                          </span>
                        )}
                      </div>
                      <div role="list" className="helmx-tab-switcher-list">
                        {renderEntries(section.entries, section.startIndex)}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {entries.length > 0 && !isGrouped && (
              <div role="list" className="helmx-tab-switcher-list">
                {renderEntries(entries, 0)}
              </div>
            )}

            {filteredExtraSections.map((section, sectionIdx) => (
              <div key={`${sectionIdx}:${section.label}`} className="helmx-tab-switcher-section">
                <div className="helmx-tab-switcher-section-label">{section.label}</div>
                <div role="list" className="helmx-tab-switcher-list">
                  {section.items.map((item, itemIdx) => {
                    const flatIndex = section.startIndex + itemIdx
                    const isHighlighted = flatIndex === listNav.activeIndex
                    return (
                      <div
                        key={item.key} id={getOptionId(flatIndex)} ref={listNav.getItemRef(flatIndex)} role="listitem"
                        className={joinClass('helmx-tab-switcher-row', isHighlighted ? 'is-highlighted' : undefined)}
                        data-section-item-key={item.key} data-highlighted={isHighlighted ? 'true' : undefined}
                        onMouseEnter={(e) => listNav.hoverIndex(flatIndex, e)}
                      >
                        <SwitcherRowButton icon={item.icon} label={item.label} title={item.title} subtitle={item.subtitle} trailing={item.trailing} onClick={() => { section.onSelect(item.key); onOpenChange(false) }} />
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </>
        )}
      </MobileSheet>
    </Dialog>
  )
}
