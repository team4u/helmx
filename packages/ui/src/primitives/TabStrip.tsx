/** Quiet Surface dynamic `<TabStrip>` primitive (`@helmx/ui`). */
import { useWindowHeader } from './window-viewport.js'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { IconButton } from './Button.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './DropdownMenu.js'
import { PointDropdownMenu } from './PointDropdownMenu.js'
import { Popover, PopoverContent, PopoverHeader, PopoverItem, PopoverTrigger } from './Popover.js'
import { Tooltip } from './Tooltip.js'
import { TabIndicatorSlot } from './TabIndicatorSlot.js'
import { Kbd } from './InlineTags.js'
import { TabSwitcherDialog, type TabSwitcherSection } from './TabSwitcherDialog.js'
import { useContextMenuTrigger } from './context-menu-model.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { buildTabDisplayGroups, hasRenderableMenuItems, useNavigationDismiss } from './tab-group-model.js'
import { firstNonFixedIndex, type TabStripItem } from './tab-strip-model.js'
import { useArrowItemNavigation } from './roving-nav.js'
import { useHorizontalOverflow } from './use-horizontal-overflow.js'
import { useTabStripReorder } from './use-tab-strip-reorder.js'

export type { TabStripItem }
export type TabStripVariant = 'workspace' | 'panel'
/**
 * Narrow-width strategy. `'auto'` (default) folds the strip into a single compact trigger
 * opening the shared switcher; `'never'` keeps every tab directly clickable in a horizontally
 * scrolling list with the real overflow button, however narrow the host container gets.
 */
export type TabStripCollapse = 'auto' | 'never'
export interface TabStripOverflowGroup { id: string; label: string; itemKeys: ReadonlyArray<string> }

export interface TabStripLabels {
  close?: string
  closeOthers?: string
  closeToRight?: string
  closeAll?: string
  pin?: string
  allTabs?: string
  openTabsCount?: (count: number) => string
  tabActions?: string
  batchSelected?: string
}

export interface TabStripProps {
  items: ReadonlyArray<TabStripItem>
  activeKey: string
  variant?: TabStripVariant
  ariaLabel: string
  onActivate: (key: string) => void
  selectedKeys?: ReadonlySet<string>
  /** Return true when a modifier gesture toggles selection instead of activating the tab. */
  onToggleSelection?: (key: string, event: ReactMouseEvent | ReactKeyboardEvent) => boolean
  onReorder?: (fromKey: string, toIndex: number) => void
  onPin?: (key: string) => void
  onClose?: (key: string) => void
  onCloseOthers?: (key: string) => void
  onCloseToRight?: (key: string) => void
  onCloseAll?: () => void
  renderMenuItems?: (item: TabStripItem, closeMenu: () => void) => ReactNode
  /** Strip-wide actions appear only in the toolbar menu, never on a background tab. */
  containerMenuItems?: ReactNode
  beforeMenu?: ReactNode
  leading?: ReactNode
  afterList?: ReactNode
  trailing?: ReactNode
  overflowGroups?: ReadonlyArray<TabStripOverflowGroup>
  overflowGroupThreshold?: number
  compactSections?: ReadonlyArray<TabSwitcherSection>
  labels?: TabStripLabels
  closeShortcut?: string
  visible?: boolean
  className?: string
  collapse?: TabStripCollapse
}

const VARIANT_CLASS: Record<TabStripVariant, string> = { workspace: 'helmx-tab-strip-workspace', panel: 'helmx-tab-strip-panel' }
const hasSlot = (node: ReactNode): boolean => node !== undefined && node !== null && node !== false
const bindMapRef = <T extends Element>(map: Map<string, T>, key: string) => (node: T | null): void => {
  if (node) map.set(key, node)
  else map.delete(key)
}

export function TabStrip({
  items, activeKey, variant = 'panel', ariaLabel, onActivate, selectedKeys, onToggleSelection, onReorder, onPin, onClose, onCloseOthers,
  onCloseToRight, onCloseAll, renderMenuItems, containerMenuItems, beforeMenu, leading, afterList, trailing, overflowGroups,
  overflowGroupThreshold = 4, compactSections, labels, closeShortcut, visible = true, className, collapse = 'auto',
}: TabStripProps): ReactNode {
  const close = labels?.close ?? 'Close'
  const closeOthers = labels?.closeOthers ?? 'Close Others'
  const closeAll = labels?.closeAll ?? 'Close All'
  const pin = labels?.pin ?? 'Keep Open'
  const allTabs = labels?.allTabs ?? 'All open tabs'
  const tabActions = labels?.tabActions ?? 'Tab actions'
  const openTabsCount = (count: number) => labels?.openTabsCount ? labels.openTabsCount(count) : count === 1 ? '1 open tab' : `${count} open tabs`

  const batchSelectionDescriptionId = useId()
  const headerRef = useWindowHeader()
  const listRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef(new Map<string, HTMLDivElement>())
  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const pendingFocusKeyRef = useRef<string | null>(null)

  const [rovingKey, setRovingKey] = useState<string | null>(null)
  const [surface, setSurface] = useState<'overflow' | 'menu' | 'switcher'>()
  const overflowOpen = surface === 'overflow'
  const stripMenuOpen = surface === 'menu'
  const compactSwitcherOpen = surface === 'switcher'
  // A delayed Radix close must not dismiss the next surface.
  const toggle = (name: NonNullable<typeof surface>) => (open: boolean) =>
    setSurface(current => open ? name : current === name ? undefined : current)
  const setCompactSwitcherOpen = toggle('switcher')
  const setOverflowOpen = toggle('overflow')
  const closeStripMenu = useCallback(() => setSurface(current => current === 'menu' ? undefined : current), [])

  const reorder = useTabStripReorder({ items, visible, onActivate, onReorder, listRef, itemRefs })
  const tabContextMenu = useContextMenuTrigger<string>({
    returnFocusSelector: 'button[role="tab"]',
    disabled: reorder.isReordering || !visible,
    onOpen: () => setSurface(undefined),
  })
  const closeTabContextMenu = tabContextMenu.close

  useEffect(() => {
    if (visible) return
    setSurface(undefined)
    closeTabContextMenu()
  }, [visible, closeTabContextMenu])

  useNavigationDismiss(overflowOpen || stripMenuOpen, () => setSurface(undefined))

  const itemsLayoutKey = useMemo(() => items.map((i) => `${i.key}\u001f${i.label}`).join('\u001e'), [items])
  // The overflow trigger can shrink the list again after activation. Follow layout changes only,
  // so manual scrolling never snaps back to the selected tab.
  const revealSelection = useCallback(() => {
    const list = listRef.current
    if (!visible || !list || list.scrollWidth <= list.clientWidth) return
    const item = itemRefs.current.get(rovingKey ?? activeKey)
    item?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [activeKey, rovingKey, visible])
  const overflow = useHorizontalOverflow(listRef, {
    layoutKey: itemsLayoutKey, onResize: collapse === 'never' ? revealSelection : undefined,
  })
  const isOverflowing = overflow.left || overflow.right
  const hasMultipleTabs = items.length >= 2

  const tabStopKey = useMemo(() => {
    if (rovingKey !== null && items.some((i) => i.key === rovingKey)) return rovingKey
    return items.some((i) => i.key === activeKey) ? activeKey : (items[0]?.key ?? '')
  }, [items, rovingKey, activeKey])

  useEffect(() => {
    setRovingKey(null)
    itemRefs.current.get(activeKey)?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [activeKey])

  const focusTabButton = useCallback((key: string) => {
    const btn = tabButtonRefs.current.get(key)
    if (btn) { btn.focus(); btn.scrollIntoView?.({ inline: 'nearest', block: 'nearest' }) }
  }, [])

  const itemsOrderKey = useMemo(() => items.map((i) => i.key).join('\u001e'), [items])
  useEffect(() => {
    const pending = pendingFocusKeyRef.current
    if (pending === null) return
    pendingFocusKeyRef.current = null
    if (!items.some((i) => i.key === pending)) return
    setRovingKey(pending)
    focusTabButton(pending)
  }, [itemsOrderKey, items, focusTabButton])

  const handleTabListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || isImeComposingEvent(event) || event.ctrlKey || event.metaKey || items.length === 0) return
      const targetEl = event.target instanceof Element ? event.target.closest('[role="tab"]') : null
      if (!targetEl || !event.currentTarget.contains(targetEl)) return
      const idx = items.findIndex((i) => i.key === targetEl.getAttribute('data-tab-key'))
      if (idx === -1) return
      const cur = items[idx]!
      const { key } = event

      if (onReorder && event.altKey && event.shiftKey && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        const nextIdx = key === 'ArrowLeft' ? idx - 1 : idx + 1
        if (cur.fixed || nextIdx < firstNonFixedIndex(items) || nextIdx >= items.length) return
        event.preventDefault()
        pendingFocusKeyRef.current = cur.key
        setRovingKey(cur.key)
        onReorder(cur.key, nextIdx)
        return
      }
      if (event.altKey || event.shiftKey) return

      if ((key === 'Delete' || key === 'Backspace') && onClose) {
        if (cur.fixed) return
        event.preventDefault()
        const nextFocus = items[idx + 1] ?? items[idx - 1]
        if (nextFocus) pendingFocusKeyRef.current = nextFocus.key
        onClose(cur.key)
        return
      }

      const nextIdx =
        key === 'ArrowRight' ? (idx + 1) % items.length
          : key === 'ArrowLeft' ? (idx - 1 + items.length) % items.length
            : key === 'Home' ? 0 : key === 'End' ? items.length - 1 : -1
      if (nextIdx === -1) return
      event.preventDefault()
      setRovingKey(items[nextIdx]!.key)
      focusTabButton(items[nextIdx]!.key)
    },
    [items, focusTabButton, onReorder, onClose],
  )

  const handleTabListFocusCapture = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const targetEl = event.target instanceof Element ? event.target.closest('[data-tab-key]') : null
    const key = targetEl && event.currentTarget.contains(targetEl) ? targetEl.getAttribute('data-tab-key') : null
    if (key) setRovingKey(key)
  }, [])

  const handleTabListBlur = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null
    if (related === null || !event.currentTarget.contains(related)) setRovingKey(null)
  }, [])

  const activeStripItem = activeKey ? items.find(item => item.key === activeKey) : undefined
  const contextItem = tabContextMenu.target == null ? undefined : items.find(item => item.key === tabContextMenu.target)
  const closableCount = items.reduce((count, item) => item.fixed ? count : count + 1, 0)
  const hasOtherClosable = (key: string) => items.some(item => item.key !== key && !item.fixed)
  const hasBatch = Boolean(onCloseOthers || onCloseToRight || onCloseAll)
  const hasContainerMenu = hasRenderableMenuItems(containerMenuItems)
  const container = hasContainerMenu ? containerMenuItems : null
  const canPin = (item: TabStripItem) => Boolean(onPin && item.preview && !item.fixed)
  const hasActions = (item: TabStripItem, context: boolean) =>
    canPin(item) || (closableCount > 0 && (hasBatch || (context && !item.fixed && !!onClose)))

  // Re-read custom actions on opening: their availability may depend on state outside the strip.
  const stripCustom = useMemo(() => {
    void stripMenuOpen
    return activeStripItem && renderMenuItems?.(activeStripItem, closeStripMenu)
  }, [activeStripItem, items, renderMenuItems, closeStripMenu, stripMenuOpen, onPin, onClose, onCloseOthers, onCloseToRight, onCloseAll, hasContainerMenu])
  const contextCustom = useMemo(() => contextItem && renderMenuItems?.(contextItem, closeTabContextMenu),
    [contextItem, items, renderMenuItems, closeTabContextMenu, onPin, onClose, onCloseOthers, onCloseToRight, onCloseAll])

  const renderMenu = (item: TabStripItem | undefined, custom: ReactNode, context: boolean) => {
    const containerActions = context ? null : container
    const done = context ? closeTabContextMenu : closeStripMenu
    const run = (action: () => void) => () => {
      done()
      action()
    }
    if (!item) {
      if (context || !onCloseAll || !closableCount) return containerActions
      return <>
        {containerActions}
        {containerActions != null && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={run(onCloseAll)}>{closeAll}</DropdownMenuItem>
      </>
    }
    const hasCustom = hasRenderableMenuItems(custom)
    if (!hasCustom && !hasActions(item, context)) return containerActions
    const key = item.key
    // The merged toolbar already exposes ×. Keep disabled batch actions in the context menu.
    const showClose = containerActions == null && !item.fixed && !!onClose
    const others = hasOtherClosable(key)
    const targetIndex = items.findIndex(tab => tab.key === key)
    const right = items.some((other, index) => index > targetIndex && !other.fixed)
    const showOthers = onCloseOthers && (containerActions == null || others)
    const showRight = onCloseToRight && (containerActions == null || right)
    const showAll = onCloseAll && (containerActions == null || closableCount > 1)
    const batch = showOthers || showRight || showAll
    const showPin = canPin(item)
    // Never show the active-tab close shortcut when targeting an inactive background tab.
    const shortcut = key === activeKey && closeShortcut?.trim()
    return <>
      {hasCustom && custom}
      {hasCustom && (showPin || showClose) && <DropdownMenuSeparator />}
      {showPin && <DropdownMenuItem icon="check" onSelect={run(() => onPin?.(key))}>{pin}</DropdownMenuItem>}
      {showClose && <DropdownMenuItem icon="x" shortcut={shortcut ? <Kbd size="sm" desktopOnly>{shortcut}</Kbd> : undefined}
        onSelect={run(() => onClose(key))}>{close}</DropdownMenuItem>}
      {(hasCustom || showPin || showClose) && (containerActions != null || batch) && <DropdownMenuSeparator />}
      {containerActions}
      {containerActions != null && batch && <DropdownMenuSeparator />}
      {showOthers && <DropdownMenuItem disabled={!others} onSelect={run(() => onCloseOthers(key))}>{closeOthers}</DropdownMenuItem>}
      {showRight && <DropdownMenuItem disabled={!right} onSelect={run(() => onCloseToRight(key))}>{labels?.closeToRight ?? 'Close Tabs to the Right'}</DropdownMenuItem>}
      {showAll && <DropdownMenuItem disabled={!closableCount} onSelect={run(onCloseAll)}>{closeAll}</DropdownMenuItem>}
    </>
  }
  const stripMenu = renderMenu(activeStripItem, stripCustom, false)
  const contextMenu = renderMenu(contextItem, contextCustom, true)
  const showMenu = stripMenu != null
  const handleItemContextMenu = (item: TabStripItem, event: ReactMouseEvent<HTMLDivElement>) => {
    if (reorder.isReordering || !visible) return
    if (!hasActions(item, true) && !hasRenderableMenuItems(renderMenuItems?.(item, closeTabContextMenu))) return
    const button = tabButtonRefs.current.get(item.key) ?? null
    tabContextMenu.openFor(item.key, event, { returnFocusElement: button, keyboardAnchorElement: button })
  }
  useEffect(() => { if (!showMenu && stripMenuOpen) closeStripMenu() }, [showMenu, stripMenuOpen, closeStripMenu])
  const dismissContext = tabContextMenu.open && contextMenu == null
  useEffect(() => { if (dismissContext) closeTabContextMenu() }, [dismissContext, closeTabContextMenu])

  const showOverflowTrigger = isOverflowing || hasMultipleTabs
  const hasEndCluster = showOverflowTrigger || hasSlot(beforeMenu) || showMenu || hasSlot(trailing)
  const tabIconSize = variant === 'workspace' ? 14 : 13
  const closeIconSize = variant === 'workspace' ? 13 : 12
  const trimmedShortcut = closeShortcut?.trim()
  const firstFixedItem = items[0]?.fixed === true ? items[0] : null
  const compactTriggerLabel = activeStripItem?.label ?? openTabsCount(items.length)

  const canCompactCloseOthers = Boolean(onCloseOthers && activeStripItem && hasOtherClosable(activeStripItem.key))
  const canCompactCloseAll = Boolean(onCloseAll && closableCount >= 2)
  const compactSwitcherMenuItems =
    canCompactCloseOthers || canCompactCloseAll ? (
      <>
        {canCompactCloseOthers && activeStripItem && (
          <DropdownMenuItem onSelect={() => { onCloseOthers!(activeStripItem.key); setCompactSwitcherOpen(false) }}>{closeOthers}</DropdownMenuItem>
        )}
        {canCompactCloseAll && (
          <DropdownMenuItem onSelect={() => { onCloseAll!(); setCompactSwitcherOpen(false) }}>{closeAll}</DropdownMenuItem>
        )}
      </>
    ) : undefined

  const resolvedOverflowGroups = useMemo(() => {
    const grouped = buildTabDisplayGroups(items, overflowGroups, overflowGroupThreshold, {
      preserveItemOrder: true,
      makeUngrouped: (leftover) => ({ id: '__ungrouped', label: allTabs, itemKeys: leftover.map((i) => i.key) }),
    })
    return grouped.length > 0 ? grouped.map(({ group, items: groupItems }) => ({ id: group.id, label: group.label, items: groupItems })) : null
  }, [overflowGroups, overflowGroupThreshold, items, allTabs])

  const renderTabIndicator = (item: TabStripItem): ReactNode => (
    <TabIndicatorSlot statusTone={item.statusTone} statusLabel={item.statusLabel} statusClassName="helmx-tab-strip-status" dirty={item.dirty} dirtyClassName="helmx-tab-strip-dirty" />
  )

  const overflowNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.helmx-tab-strip-popover-item',
    rowSelector: '.helmx-tab-strip-popover-row',
    rowActionSelector: '.helmx-tab-strip-popover-close',
    orientation: 'vertical',
    roving: true,
    enabled: visible && overflowOpen,
  })

  const renderPopoverRow = (item: TabStripItem): ReactNode => {
    const isActive = item.key === activeKey
    const isSelected = selectedKeys?.has(item.key) === true
    return (
      <div key={item.key} className="helmx-tab-strip-popover-row">
        <PopoverItem
          active={isActive}
          selected={isActive || isSelected}
          aria-current={isActive ? 'true' : undefined}
          className="helmx-tab-strip-popover-item"
          icon={item.icon !== undefined ? <span className="helmx-tab-strip-popover-leading"><HelmxIcon name={item.icon} size={13} /></span> : undefined}
          trailing={isSelected ? <HelmxIcon name="check" size={13} /> : (renderTabIndicator(item) ?? undefined)}
          aria-pressed={isSelected || undefined}
          onClick={(event) => {
            if (onToggleSelection?.(item.key, event)) return
            onActivate(item.key)
            setOverflowOpen(false)
          }}
        >
          <span className={joinClass('helmx-tab-strip-popover-label', item.preview ? 'is-preview' : undefined)}>{item.label}</span>
        </PopoverItem>
        {!item.fixed && onClose && (
          <IconButton icon="x" size="xs" variant="ghost" label={`${close} ${item.label}`} className="helmx-tab-strip-popover-close" onClick={() => onClose(item.key)} />
        )}
      </div>
    )
  }

  return (
    <div
      ref={headerRef}
      className={joinClass('helmx-tab-strip', VARIANT_CLASS[variant], className)}
      data-variant={variant}
      data-overflowing={isOverflowing ? 'true' : undefined}
      data-multi-tabs={hasMultipleTabs ? 'true' : undefined}
      data-reordering={reorder.isReordering ? 'true' : undefined}
      data-collapse={collapse}
    >
      {!!selectedKeys?.size && labels?.batchSelected && <span id={batchSelectionDescriptionId} hidden>{labels.batchSelected}</span>}
      {hasSlot(leading) && <div className="helmx-tab-strip-leading">{leading}</div>}
      <div
        ref={listRef} role="tablist" tabIndex={-1} aria-label={ariaLabel} aria-orientation="horizontal"
        className="helmx-tab-strip-list helmx-scroll-fade-x"
        data-overflow-left={overflow.left ? 'true' : undefined}
        data-overflow-right={overflow.right ? 'true' : undefined}
        onKeyDown={handleTabListKeyDown} onFocusCapture={handleTabListFocusCapture} onBlur={handleTabListBlur} onClickCapture={reorder.handleListClickCapture}
      >
        {items.map((item, itemIndex) => {
          const isActive = item.key === activeKey
          const isSelected = selectedKeys?.has(item.key) === true
          const isFixed = item.fixed === true
          const isPreview = item.preview === true
          const isDirty = item.dirty === true
          const hasIndicator = item.statusTone !== undefined || isDirty
          const closable = !isFixed && onClose !== undefined
          const offsetX = reorder.getItemOffsetX(itemIndex)

          return (
            <div
              key={item.key}
              ref={bindMapRef(itemRefs.current, item.key)}
              className={joinClass(
                'helmx-tab-strip-item',
                isActive ? 'is-active' : undefined, isFixed ? 'is-fixed' : undefined, isPreview ? 'is-preview' : undefined,
                isDirty ? 'is-dirty' : undefined, hasIndicator ? 'has-indicator' : undefined, closable ? 'is-closable' : undefined,
              )}
              style={offsetX !== 0 ? { transform: `translateX(${offsetX}px)` } : undefined}
              data-window-no-drag="" data-tab-key={item.key} data-batch-selected={isSelected || undefined} data-active={isActive ? 'true' : undefined} data-fixed={isFixed ? 'true' : undefined}
              data-preview={isPreview ? 'true' : undefined} data-dirty={isDirty ? 'true' : undefined}
              data-dragging={reorder.draggingKey === item.key ? 'true' : undefined}
              data-context-menu-open={tabContextMenu.isOpenFor(item.key) ? 'true' : undefined}
              onContextMenu={(e) => handleItemContextMenu(item, e)}
              onPointerDown={(e) => reorder.handleItemPointerDown(item, e)}
              onLostPointerCapture={reorder.handleItemLostPointerCapture}
              onMouseDown={(e) => { if (e.button === 1 && closable) e.preventDefault() }}
              onAuxClick={(e) => { if (e.button === 1 && closable) { e.preventDefault(); onClose(item.key) } }}
            >
              <button
                ref={bindMapRef(tabButtonRefs.current, item.key)}
                type="button" role="tab" aria-selected={isActive} tabIndex={item.key === tabStopKey ? 0 : -1}
                data-tab-key={item.key} title={item.title ?? item.label} className="helmx-tab-strip-trigger"
                aria-describedby={isSelected && labels?.batchSelected ? batchSelectionDescriptionId : undefined}
                onClick={(event) => { if (!onToggleSelection?.(item.key, event)) onActivate(item.key) }}
                onKeyDown={(event) => {
                  if ((event.key === ' ' || event.key === 'Enter') && !event.repeat && !isImeComposingEvent(event) && onToggleSelection?.(item.key, event)) {
                    event.preventDefault()
                  }
                }}
                onDoubleClick={(event) => {
                  if (onToggleSelection && (event.ctrlKey || event.metaKey)) return
                  if (isPreview && !isFixed && onPin) onPin(item.key)
                }}
              >
                {item.icon !== undefined && <span className="helmx-tab-strip-icon" aria-hidden="true"><HelmxIcon name={item.icon} size={tabIconSize} /></span>}
                {isSelected && <HelmxIcon name="check" size={tabIconSize} className="helmx-tab-strip-selection-mark" />}
                <span className="helmx-tab-strip-label">{item.label}</span>
                {!closable && renderTabIndicator(item)}
              </button>
              {closable && (
                <Tooltip content={isActive && trimmedShortcut ? `${close} (${trimmedShortcut})` : close} side="bottom">
                  <button
                    type="button" className="helmx-tab-strip-close" tabIndex={-1} aria-label={`${close} ${item.label}`}
                    onClick={(e) => { e.stopPropagation(); onClose(item.key) }}
                  >
                    {hasIndicator && <span className="helmx-tab-strip-indicator" aria-hidden="true">{renderTabIndicator(item)}</span>}
                    <span className="helmx-tab-strip-close-icon" aria-hidden="true"><HelmxIcon name="x" size={closeIconSize} /></span>
                  </button>
                </Tooltip>
              )}
            </div>
          )
        })}
      </div>

      {items.length > 0 && collapse !== 'never' && (
        <div className="helmx-tab-strip-compact">
          {firstFixedItem && activeKey !== firstFixedItem.key && (
            <IconButton icon="arrow-left" size="sm" variant="ghost" label={firstFixedItem.label} title={firstFixedItem.title ?? firstFixedItem.label} className="helmx-tab-strip-compact-back" onClick={() => onActivate(firstFixedItem.key)} />
          )}
          <button
            type="button" className="helmx-tab-strip-compact-trigger" aria-haspopup="dialog" aria-expanded={visible && compactSwitcherOpen}
            aria-label={`${compactTriggerLabel} — ${allTabs}`} title={activeStripItem?.title ?? compactTriggerLabel}
            onClick={() => setCompactSwitcherOpen(true)}
          >
            {activeStripItem?.icon !== undefined && <span className="helmx-tab-strip-icon" aria-hidden="true"><HelmxIcon name={activeStripItem.icon} size={13} /></span>}
            <span className={joinClass('helmx-tab-strip-compact-label', activeStripItem?.preview ? 'is-preview' : undefined)}>{compactTriggerLabel}</span>
            {activeStripItem && renderTabIndicator(activeStripItem)}
            <span className="helmx-tab-strip-compact-chevron" aria-hidden="true"><HelmxIcon name="chevron-down" size={12} /></span>
          </button>
          <TabSwitcherDialog
            open={visible && compactSwitcherOpen} onOpenChange={setCompactSwitcherOpen} title={allTabs}
            items={items} activeKey={activeKey} onActivate={onActivate} onClose={onClose} onPin={onPin}
            extraSections={compactSections} menuItems={compactSwitcherMenuItems}
            labels={{ closeTab: close, pin, moreActions: tabActions }}
          />
        </div>
      )}

      {hasSlot(afterList) && <div className="helmx-tab-strip-after-list">{afterList}</div>}

      {hasEndCluster && (
        <div className="helmx-tab-strip-end">
          {showOverflowTrigger && (
            <div className="helmx-tab-strip-overflow">
              <Popover open={visible && overflowOpen} onOpenChange={setOverflowOpen}>
                <PopoverTrigger asChild>
                  <button type="button" className="helmx-tab-strip-overflow-btn" aria-label={allTabs} title={allTabs}>
                    <HelmxIcon name="chevron-down" size={12} />
                    <span className="helmx-tab-strip-overflow-count tabular-nums">{items.length}</span>
                  </button>
                </PopoverTrigger>
                <PopoverContent portalled align="end" sideOffset={4} className="helmx-tab-strip-popover">
                  <PopoverHeader title={allTabs} subtitle={openTabsCount(items.length)} divider />
                  <div ref={overflowNav.containerRef} className="helmx-tab-strip-popover-list" onKeyDown={overflowNav.onKeyDown} onFocusCapture={overflowNav.onFocusCapture}>
                    {resolvedOverflowGroups
                      ? resolvedOverflowGroups.map((group) => (
                          <div key={group.id} className="helmx-tab-strip-popover-group" data-group-id={group.id}>
                            <div className="helmx-tab-strip-popover-group-header">
                              <span className="helmx-tab-strip-popover-group-label">{group.label}</span>
                              <span className="helmx-tab-strip-popover-group-count tabular-nums">{group.items.length}</span>
                            </div>
                            {group.items.map(renderPopoverRow)}
                          </div>
                        ))
                      : items.map(renderPopoverRow)}
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          )}

          {beforeMenu}
          {showMenu && (
            <DropdownMenu open={visible && stripMenuOpen} onOpenChange={(nextOpen) => { if (nextOpen) closeTabContextMenu(); toggle('menu')(nextOpen) }}>
              <DropdownMenuTrigger asChild>
                <button type="button" className="helmx-tab-strip-menu-btn" aria-label={tabActions} title={tabActions}>
                  <HelmxIcon name="more-horizontal" size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent portalled align="end" sideOffset={4}>
                {stripMenu}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {hasSlot(trailing) && <div className="helmx-tab-strip-trailing">{trailing}</div>}
        </div>
      )}

      <PointDropdownMenu {...tabContextMenu.menuProps} point={visible && contextMenu != null ? tabContextMenu.point : null} aria-label={tabActions}>
        {contextMenu}
      </PointDropdownMenu>
    </div>
  )
}
