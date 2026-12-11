/**
 * Quiet Surface dynamic `<TabStrip>` primitive (`@helmx/ui`).
 *
 * Shared by both the host workspace (`variant="workspace"`, 40px) and panel/plugin
 * divider bars (`variant="panel"`, 36px aligned with `Tabs(variant="underline")`):
 * - WAI-ARIA `role="tablist"` with horizontal roving keyboard navigation
 *   (`ArrowLeft`/`ArrowRight`/`Home`/`End`) across `<button role="tab">` triggers
 *   and zero nested `<button>` elements;
 * - VS Code-style italic preview slots with double-click pin (`onPin`), dirty dot
 *   (`●`) transitioning to `×` on hover/focus-within inside `@media (hover: hover)`
 *   while keeping clear touch targets under `@media (hover: none)`;
 * - Middle-click close (`button === 1`), active-tab `...` actions `<DropdownMenu>`,
 *   per-tab right-click / keyboard (`ContextMenu` / `Shift+F10`) `<PointDropdownMenu>`
 *   (including inactive background tabs, omitting `closeShortcut` when targeting a
 *   non-active tab), and an overflow / narrow-pane "All open tabs" `<Popover>`, plus
 *   optional `leading` and `trailing` compact slots;
 * - Never binds browser-reserved `Mod+W` / `Ctrl+W`;
 * - SSR `renderToString` safe and Fast Refresh compliant (exports components + TS types only).
 */
import {
  useCallback,
  useEffect,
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
import { Kbd } from './InlineTags.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './DropdownMenu.js'
import { PointDropdownMenu } from './PointDropdownMenu.js'
import { useContextMenuTrigger } from './context-menu-model.js'
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverTrigger,
} from './Popover.js'
import type { TabStripItem } from './tab-strip-model.js'
import { buildTabDisplayGroups, hasRenderableMenuItems } from './tab-group-model.js'
import { TabIndicatorSlot } from './TabIndicatorSlot.js'
import { TabSwitcherDialog, type TabSwitcherSection } from './TabSwitcherDialog.js'
import { Tooltip } from './Tooltip.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { useArrowItemNavigation } from './use-arrow-item-navigation.js'
import { useHorizontalOverflow } from './use-horizontal-overflow.js'
import { useTabStripReorder } from './use-tab-strip-reorder.js'

export type { TabStripItem }

export type TabStripVariant = 'workspace' | 'panel'

/** Optional read-only semantic group rendered inside the `[▾ N]` overflow popover. */
export interface TabStripOverflowGroup {
  id: string
  label: string
  itemKeys: ReadonlyArray<string>
}

export interface TabStripLabels {
  close?: string
  closeOthers?: string
  closeToRight?: string
  closeAll?: string
  pin?: string
  allTabs?: string
  openTabsCount?: (count: number) => string
  tabActions?: string
}

export interface TabStripProps {
  items: ReadonlyArray<TabStripItem>
  activeKey: string
  /** `'workspace'`: 40px desktop workspace strip with bottom-attached Edge-style tabs; `'panel'`: 36px container divider strip aligned with `Tabs(variant="underline")` baseline (customizable via `--tab-strip-h` / `--tab-strip-bg`). */
  variant?: TabStripVariant
  ariaLabel: string
  onActivate: (key: string) => void
  /** Optional drag-and-drop & keyboard (`Alt+Shift+ArrowLeft/Right`) tab reorder handler. */
  onReorder?: (fromKey: string, toIndex: number) => void
  /** Double-click on a preview tab or Pin action in the tab menu. */
  onPin?: (key: string) => void
  /** Close button, middle-click (`button === 1`), or Close menu action on non-fixed tabs. */
  onClose?: (key: string) => void
  onCloseOthers?: (key: string) => void
  onCloseToRight?: (key: string) => void
  onCloseAll?: () => void
  /** Optional custom menu items rendered before built-in Pin/Close/batch items in the tab actions (`...` and right-click) menu. */
  renderMenuItems?: (item: TabStripItem, closeMenu: () => void) => ReactNode
  /** Left-aligned compact actions slot rendered before the tablist (e.g. exit maximize or folders popover trigger). */
  leading?: ReactNode
  /** Inline actions slot rendered immediately after the tablist (outside `role="tablist"`, e.g. browser-style `+` new-tab button); stays pinned next to the scrollport when overflowing and follows the compact trigger in narrow mode. */
  afterList?: ReactNode
  /** Right-aligned compact actions slot (e.g. Edit/Save/Delete or panel controls). */
  trailing?: ReactNode
  /** Optional read-only semantic groups rendered inside the `[▾ N]` overflow popover when >= threshold & >= 2 groups. */
  overflowGroups?: ReadonlyArray<TabStripOverflowGroup>
  /** Minimum open tab count required to show group headers in the `[▾ N]` overflow popover (default `4`). */
  overflowGroupThreshold?: number
  /** Optional secondary action sections forwarded to the compact `<TabSwitcherDialog>`. */
  compactSections?: ReadonlyArray<TabSwitcherSection>
  /** Localized labels (defaults in English). */
  labels?: TabStripLabels
  /** Optional formatted keyboard shortcut displayed on the active tab's close tooltip and `...` menu Close item. */
  closeShortcut?: string
  /** When false (e.g. collapsed keep-alive container or `<Activity mode="hidden">`), dismisses portalled overlays. Defaults to `true`. */
  visible?: boolean
  className?: string
}

interface ResolvedTabStripLabels {
  close: string
  closeOthers: string
  closeToRight: string
  closeAll: string
  pin: string
  allTabs: string
  openTabsCount: (count: number) => string
  tabActions: string
}

const DEFAULT_LABELS: ResolvedTabStripLabels = {
  close: 'Close',
  closeOthers: 'Close Others',
  closeToRight: 'Close Tabs to the Right',
  closeAll: 'Close All',
  pin: 'Keep Open',
  allTabs: 'All open tabs',
  openTabsCount: (count: number) => (count === 1 ? '1 open tab' : `${count} open tabs`),
  tabActions: 'Tab actions',
}

const VARIANT_CLASS: Record<TabStripVariant, string> = {
  workspace: 'helmx-tab-strip-workspace',
  panel: 'helmx-tab-strip-panel',
}

interface MenuCallbacks {
  onPin?: (key: string) => void
  onClose?: (key: string) => void
  onCloseOthers?: (key: string) => void
  onCloseToRight?: (key: string) => void
  onCloseAll?: () => void
}

interface ComputedTabMenu {
  target: TabStripItem
  canPin: boolean
  showClose: boolean
  showCloseOthers: boolean
  canCloseOthers: boolean
  showCloseToRight: boolean
  canCloseToRight: boolean
  showCloseAll: boolean
  canCloseAll: boolean
}

function computeTabMenu(
  items: ReadonlyArray<TabStripItem>,
  targetKey: string,
  callbacks: MenuCallbacks,
): ComputedTabMenu | null {
  const targetIdx = items.findIndex((item) => item.key === targetKey)
  if (targetIdx === -1) return null
  const target = items[targetIdx]!
  const canPin = Boolean(callbacks.onPin && target.preview === true && target.fixed !== true)
  const showClose = Boolean(callbacks.onClose && target.fixed !== true)
  const showCloseOthers = Boolean(callbacks.onCloseOthers)
  const showCloseToRight = Boolean(callbacks.onCloseToRight)
  const showCloseAll = Boolean(callbacks.onCloseAll)
  if (!canPin && !showClose && !showCloseOthers && !showCloseToRight && !showCloseAll) {
    return null
  }
  const canCloseOthers = items.some((item) => item.key !== target.key && item.fixed !== true)
  const canCloseToRight = items.some((item, idx) => idx > targetIdx && item.fixed !== true)
  const canCloseAll = items.some((item) => item.fixed !== true)
  return {
    target,
    canPin,
    showClose,
    showCloseOthers,
    canCloseOthers,
    showCloseToRight,
    canCloseToRight,
    showCloseAll,
    canCloseAll,
  }
}

function renderBuiltInTabMenuItems(
  menu: ComputedTabMenu,
  labels: ResolvedTabStripLabels,
  callbacks: MenuCallbacks,
  onActionDone?: () => void,
  closeShortcut?: string,
): ReactNode {
  const hasPrimarySection = menu.canPin || menu.showClose
  const hasBatchSection = menu.showCloseOthers || menu.showCloseToRight || menu.showCloseAll
  const key = menu.target.key
  const trimmedCloseShortcut = closeShortcut?.trim()
  return (
    <>
      {menu.canPin && (
        <DropdownMenuItem
          icon="check"
          onSelect={() => {
            onActionDone?.()
            callbacks.onPin?.(key)
          }}
        >
          {labels.pin}
        </DropdownMenuItem>
      )}
      {menu.showClose && (
        <DropdownMenuItem
          icon="x"
          shortcut={
            trimmedCloseShortcut ? (
              <Kbd size="sm" desktopOnly>
                {trimmedCloseShortcut}
              </Kbd>
            ) : undefined
          }
          onSelect={() => {
            onActionDone?.()
            callbacks.onClose?.(key)
          }}
        >
          {labels.close}
        </DropdownMenuItem>
      )}
      {hasPrimarySection && hasBatchSection && <DropdownMenuSeparator />}
      {menu.showCloseOthers && (
        <DropdownMenuItem
          disabled={!menu.canCloseOthers}
          onSelect={() => {
            onActionDone?.()
            callbacks.onCloseOthers?.(key)
          }}
        >
          {labels.closeOthers}
        </DropdownMenuItem>
      )}
      {menu.showCloseToRight && (
        <DropdownMenuItem
          disabled={!menu.canCloseToRight}
          onSelect={() => {
            onActionDone?.()
            callbacks.onCloseToRight?.(key)
          }}
        >
          {labels.closeToRight}
        </DropdownMenuItem>
      )}
      {menu.showCloseAll && (
        <DropdownMenuItem
          disabled={!menu.canCloseAll}
          onSelect={() => {
            onActionDone?.()
            callbacks.onCloseAll?.()
          }}
        >
          {labels.closeAll}
        </DropdownMenuItem>
      )}
    </>
  )
}

interface ResolvedTabMenuData {
  target: TabStripItem
  builtIn: ComputedTabMenu | null
  custom: ReactNode
  hasCustom: boolean
}

function hasActionableBuiltInTabMenu(
  builtIn: ComputedTabMenu | null,
  callbacks: MenuCallbacks,
  options: { requireBatchForClose: boolean },
): boolean {
  if (builtIn === null) return false
  if (builtIn.canPin) return true
  if (options.requireBatchForClose) {
    const hasBatch = Boolean(
      callbacks.onCloseOthers || callbacks.onCloseToRight || callbacks.onCloseAll,
    )
    return (
      hasBatch &&
      (builtIn.showClose ||
        builtIn.canCloseOthers ||
        builtIn.canCloseToRight ||
        builtIn.canCloseAll)
    )
  }
  return (
    builtIn.showClose ||
    builtIn.canCloseOthers ||
    builtIn.canCloseToRight ||
    builtIn.canCloseAll
  )
}

function buildTabMenuData(
  items: ReadonlyArray<TabStripItem>,
  targetItem: TabStripItem,
  callbacks: MenuCallbacks,
  renderMenuItems: ((item: TabStripItem, closeMenu: () => void) => ReactNode) | undefined,
  closeMenu: () => void,
  options: { requireBatchForClose: boolean },
): ResolvedTabMenuData | null {
  const builtIn = computeTabMenu(items, targetItem.key, callbacks)
  const custom = renderMenuItems ? renderMenuItems(targetItem, closeMenu) : null
  const hasCustom = hasRenderableMenuItems(custom)
  const hasActionableBuiltIn = hasActionableBuiltInTabMenu(builtIn, callbacks, options)
  if (!hasCustom && !hasActionableBuiltIn) return null
  return {
    target: targetItem,
    builtIn,
    custom,
    hasCustom,
  }
}

function renderTabMenuSections(
  data: ResolvedTabMenuData,
  activeKey: string,
  labels: ResolvedTabStripLabels,
  callbacks: MenuCallbacks,
  onActionDone: () => void,
  closeShortcut?: string,
): ReactNode {
  // Never show the active-tab close shortcut (e.g. Alt+W) when targeting an inactive background tab.
  const effectiveCloseShortcut = data.target.key === activeKey ? closeShortcut : undefined
  return (
    <>
      {data.hasCustom && data.custom}
      {data.hasCustom && data.builtIn !== null && <DropdownMenuSeparator />}
      {data.builtIn !== null &&
        renderBuiltInTabMenuItems(
          data.builtIn,
          labels,
          callbacks,
          onActionDone,
          effectiveCloseShortcut,
        )}
    </>
  )
}

export function TabStrip({
  items,
  activeKey,
  variant = 'panel',
  ariaLabel,
  onActivate,
  onReorder,
  onPin,
  onClose,
  onCloseOthers,
  onCloseToRight,
  onCloseAll,
  renderMenuItems,
  leading,
  afterList,
  trailing,
  overflowGroups,
  overflowGroupThreshold = 4,
  compactSections,
  labels,
  closeShortcut,
  visible = true,
  className,
}: TabStripProps): ReactNode {
  const resolvedLabels: ResolvedTabStripLabels = useMemo(
    () => ({
      close: labels?.close ?? DEFAULT_LABELS.close,
      closeOthers: labels?.closeOthers ?? DEFAULT_LABELS.closeOthers,
      closeToRight: labels?.closeToRight ?? DEFAULT_LABELS.closeToRight,
      closeAll: labels?.closeAll ?? DEFAULT_LABELS.closeAll,
      pin: labels?.pin ?? DEFAULT_LABELS.pin,
      allTabs: labels?.allTabs ?? DEFAULT_LABELS.allTabs,
      openTabsCount: labels?.openTabsCount ?? DEFAULT_LABELS.openTabsCount,
      tabActions: labels?.tabActions ?? DEFAULT_LABELS.tabActions,
    }),
    [labels],
  )

  const listRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef(new Map<string, HTMLDivElement>())
  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const pendingKeyboardFocusKeyRef = useRef<string | null>(null)

  const [rovingKey, setRovingKey] = useState<string | null>(null)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [stripMenuOpen, setStripMenuOpen] = useState(false)
  const [compactSwitcherOpen, setCompactSwitcherOpen] = useState(false)

  const {
    isReordering,
    draggingKey,
    getItemOffsetX,
    handleItemPointerDown,
    handleItemLostPointerCapture,
    handleListClickCapture,
  } = useTabStripReorder({
    items,
    visible,
    onActivate,
    onReorder,
    listRef,
    itemRefs,
  })

  const tabContextMenu = useContextMenuTrigger<string>({
    returnFocusSelector: 'button[role="tab"]',
    disabled: isReordering || !visible,
    onOpen: () => {
      setStripMenuOpen(false)
      setOverflowOpen(false)
    },
  })
  const closeTabContextMenu = tabContextMenu.close

  // Dismiss portalled overlays when the host container hides while staying mounted.
  useEffect(() => {
    if (visible) return
    setCompactSwitcherOpen(false)
    setOverflowOpen(false)
    setStripMenuOpen(false)
    closeTabContextMenu()
  }, [visible, closeTabContextMenu])

  // Dismiss transient overflow/actions popovers on browser back/forward or hash navigation.
  const hasTransientMenuOpen = overflowOpen || stripMenuOpen
  useEffect(() => {
    if (!hasTransientMenuOpen || typeof window === 'undefined') return
    const handleNavigate = (): void => {
      setOverflowOpen(false)
      setStripMenuOpen(false)
    }
    window.addEventListener('popstate', handleNavigate)
    window.addEventListener('hashchange', handleNavigate)
    return () => {
      window.removeEventListener('popstate', handleNavigate)
      window.removeEventListener('hashchange', handleNavigate)
    }
  }, [hasTransientMenuOpen])

  const itemsLayoutKey = useMemo(
    () => items.map((item) => `${item.key}\u001f${item.label}`).join('\u001e'),
    [items],
  )
  const overflow = useHorizontalOverflow(listRef, { layoutKey: itemsLayoutKey })

  const isOverflowing = overflow.left || overflow.right
  const hasMultipleTabs = items.length >= 2

  const defaultStopKey = useMemo(() => {
    if (items.some((item) => item.key === activeKey)) return activeKey
    return items[0]?.key ?? ''
  }, [items, activeKey])

  const tabStopKey = useMemo(() => {
    if (rovingKey !== null && items.some((item) => item.key === rovingKey)) {
      return rovingKey
    }
    return defaultStopKey
  }, [items, rovingKey, defaultStopKey])

  // Return roving tab stop to the active tab whenever activeKey changes.
  useEffect(() => {
    setRovingKey(null)
  }, [activeKey])

  // Auto-scroll active tab into view when activeKey changes (SSR / happy-dom safe).
  useEffect(() => {
    const itemEl = itemRefs.current.get(activeKey)
    if (itemEl && typeof itemEl.scrollIntoView === 'function') {
      itemEl.scrollIntoView({ inline: 'nearest', block: 'nearest' })
    }
  }, [activeKey])

  const focusTabButton = useCallback((key: string) => {
    const btn = tabButtonRefs.current.get(key)
    if (btn) {
      btn.focus()
      if (typeof btn.scrollIntoView === 'function') {
        btn.scrollIntoView({ inline: 'nearest', block: 'nearest' })
      }
    }
  }, [])

  // Restore keyboard focus to the moved tab after `Alt+Shift+ArrowLeft/Right` reorders DOM nodes.
  const itemsOrderKey = useMemo(() => items.map((item) => item.key).join('\u001e'), [items])
  useEffect(() => {
    const pendingKey = pendingKeyboardFocusKeyRef.current
    if (pendingKey === null) return
    pendingKeyboardFocusKeyRef.current = null
    if (!items.some((item) => item.key === pendingKey)) return
    setRovingKey(pendingKey)
    focusTabButton(pendingKey)
  }, [itemsOrderKey, items, focusTabButton])

  const handleTabListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || isImeComposingEvent(event) || event.ctrlKey || event.metaKey) {
        return
      }
      const key = event.key
      if (items.length === 0) return

      const targetEl = event.target instanceof Element ? event.target.closest('[role="tab"]') : null
      if (targetEl === null || !event.currentTarget.contains(targetEl)) return

      const currentKey = targetEl.getAttribute('data-tab-key')
      const currentIdx = items.findIndex((item) => item.key === currentKey)
      if (currentIdx === -1) return

      if (
        onReorder !== undefined &&
        event.altKey &&
        event.shiftKey &&
        (key === 'ArrowLeft' || key === 'ArrowRight')
      ) {
        const currentItem = items[currentIdx]!
        if (currentItem.fixed === true) return
        let minIdx = 0
        for (let i = 0; i < items.length; i += 1) {
          if (items[i]!.fixed === true) minIdx = i + 1
        }
        const nextIdx = key === 'ArrowLeft' ? currentIdx - 1 : currentIdx + 1
        if (nextIdx < minIdx || nextIdx >= items.length) return
        event.preventDefault()
        pendingKeyboardFocusKeyRef.current = currentItem.key
        setRovingKey(currentItem.key)
        onReorder(currentItem.key, nextIdx)
        return
      }

      if (event.altKey || event.shiftKey) {
        return
      }

      if ((key === 'Delete' || key === 'Backspace') && onClose !== undefined) {
        const currentItem = items[currentIdx]!
        if (currentItem.fixed === true) return
        event.preventDefault()
        const nextFocusItem = items[currentIdx + 1] ?? items[currentIdx - 1]
        if (nextFocusItem !== undefined) {
          pendingKeyboardFocusKeyRef.current = nextFocusItem.key
        }
        onClose(currentItem.key)
        return
      }

      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') {
        return
      }

      let nextIdx = currentIdx
      if (key === 'ArrowRight') {
        nextIdx = (currentIdx + 1) % items.length
      } else if (key === 'ArrowLeft') {
        nextIdx = (currentIdx - 1 + items.length) % items.length
      } else if (key === 'Home') {
        nextIdx = 0
      } else if (key === 'End') {
        nextIdx = items.length - 1
      }

      event.preventDefault()
      const nextKey = items[nextIdx]!.key
      setRovingKey(nextKey)
      focusTabButton(nextKey)
    },
    [items, focusTabButton, onReorder, onClose],
  )

  const handleTabListFocusCapture = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const targetEl =
      event.target instanceof Element ? event.target.closest('[data-tab-key]') : null
    if (targetEl === null || !event.currentTarget.contains(targetEl)) return
    const key = targetEl.getAttribute('data-tab-key')
    if (key) {
      setRovingKey(key)
    }
  }, [])

  const handleTabListBlur = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null
    if (related !== null && event.currentTarget.contains(related)) return
    setRovingKey(null)
  }, [])

  const menuCallbacks: MenuCallbacks = useMemo(
    () => ({
      onPin,
      onClose,
      onCloseOthers,
      onCloseToRight,
      onCloseAll,
    }),
    [onPin, onClose, onCloseOthers, onCloseToRight, onCloseAll],
  )

  const closeStripMenu = useCallback(() => setStripMenuOpen(false), [])

  const activeStripItem = useMemo(
    () => (activeKey !== '' ? (items.find((item) => item.key === activeKey) ?? null) : null),
    [items, activeKey],
  )
  const stripMenuData = useMemo((): ResolvedTabMenuData | null => {
    if (activeStripItem === null) {
      if (!onCloseAll) return null
      const canCloseAll = items.some((item) => item.fixed !== true)
      if (!canCloseAll || items.length === 0) return null
      return {
        target: items[0]!,
        builtIn: {
          target: items[0]!,
          canPin: false,
          showClose: false,
          showCloseOthers: false,
          canCloseOthers: false,
          showCloseToRight: false,
          canCloseToRight: false,
          showCloseAll: true,
          canCloseAll: true,
        } satisfies ComputedTabMenu,
        custom: null,
        hasCustom: false,
      }
    }
    return buildTabMenuData(
      items,
      activeStripItem,
      menuCallbacks,
      renderMenuItems,
      closeStripMenu,
      { requireBatchForClose: true },
    )
  }, [
    activeStripItem,
    items,
    menuCallbacks,
    onCloseAll,
    renderMenuItems,
    closeStripMenu,
    stripMenuOpen,
  ])

  const contextMenuTargetKey = tabContextMenu.target
  const contextMenuTargetItem = useMemo(
    () =>
      contextMenuTargetKey !== null
        ? (items.find((item) => item.key === contextMenuTargetKey) ?? null)
        : null,
    [items, contextMenuTargetKey],
  )
  const contextMenuData = useMemo((): ResolvedTabMenuData | null => {
    if (contextMenuTargetItem === null) return null
    return buildTabMenuData(
      items,
      contextMenuTargetItem,
      menuCallbacks,
      renderMenuItems,
      closeTabContextMenu,
      { requireBatchForClose: false },
    )
  }, [
    contextMenuTargetItem,
    items,
    menuCallbacks,
    renderMenuItems,
    closeTabContextMenu,
  ])

  const handleItemContextMenu = useCallback(
    (item: TabStripItem, event: ReactMouseEvent<HTMLDivElement>) => {
      if (isReordering || !visible) return
      const builtIn = computeTabMenu(items, item.key, menuCallbacks)
      const hasActionableBuiltIn = hasActionableBuiltInTabMenu(builtIn, menuCallbacks, {
        requireBatchForClose: false,
      })
      if (!hasActionableBuiltIn) {
        if (renderMenuItems === undefined) return
        const custom = renderMenuItems(item, closeTabContextMenu)
        if (!hasRenderableMenuItems(custom)) return
      }
      const tabButton = tabButtonRefs.current.get(item.key) ?? null
      tabContextMenu.openFor(item.key, event, {
        returnFocusElement: tabButton,
        keyboardAnchorElement: tabButton,
      })
    },
    [isReordering, visible, items, menuCallbacks, renderMenuItems, closeTabContextMenu, tabContextMenu],
  )

  useEffect(() => {
    if (stripMenuData === null && stripMenuOpen) {
      setStripMenuOpen(false)
    }
  }, [stripMenuData, stripMenuOpen])

  useEffect(() => {
    if (tabContextMenu.open && contextMenuData === null) {
      closeTabContextMenu()
    }
  }, [tabContextMenu.open, contextMenuData, closeTabContextMenu])

  const showOverflowTrigger = isOverflowing || hasMultipleTabs
  const hasLeading = leading !== undefined && leading !== null && leading !== false
  const hasAfterList = afterList !== undefined && afterList !== null && afterList !== false
  const hasTrailing = trailing !== undefined && trailing !== null && trailing !== false
  const hasEndCluster = showOverflowTrigger || stripMenuData !== null || hasTrailing
  const tabIconSize = variant === 'workspace' ? 14 : 13
  const closeIconSize = variant === 'workspace' ? 13 : 12

  const firstFixedItem = items[0]?.fixed === true ? items[0] : null
  const showCompactBackToFixed = firstFixedItem !== null && activeKey !== firstFixedItem.key
  const compactTriggerLabel =
    activeStripItem !== null
      ? activeStripItem.label
      : resolvedLabels.openTabsCount(items.length)
  const compactTriggerAriaLabel =
    activeStripItem !== null
      ? `${activeStripItem.label} — ${resolvedLabels.allTabs}`
      : `${resolvedLabels.openTabsCount(items.length)} — ${resolvedLabels.allTabs}`

  const closableTabCount = useMemo(
    () => items.reduce((acc, item) => acc + (item.fixed !== true ? 1 : 0), 0),
    [items],
  )
  const canCompactCloseOthers =
    onCloseOthers !== undefined &&
    activeStripItem !== null &&
    items.some((item) => item.key !== activeStripItem.key && item.fixed !== true)
  const canCompactCloseAll = onCloseAll !== undefined && closableTabCount >= 2
  const compactSwitcherMenuItems =
    canCompactCloseOthers || canCompactCloseAll ? (
      <>
        {canCompactCloseOthers && activeStripItem !== null && (
          <DropdownMenuItem
            onSelect={() => {
              onCloseOthers(activeStripItem.key)
              setCompactSwitcherOpen(false)
            }}
          >
            {resolvedLabels.closeOthers}
          </DropdownMenuItem>
        )}
        {canCompactCloseAll && (
          <DropdownMenuItem
            onSelect={() => {
              onCloseAll()
              setCompactSwitcherOpen(false)
            }}
          >
            {resolvedLabels.closeAll}
          </DropdownMenuItem>
        )}
      </>
    ) : undefined

  const resolvedOverflowGroups = useMemo(() => {
    const grouped = buildTabDisplayGroups(items, overflowGroups, overflowGroupThreshold, {
      preserveItemOrder: true,
      makeUngrouped: (leftover) => ({
        id: '__ungrouped',
        label: resolvedLabels.allTabs,
        itemKeys: leftover.map((item) => item.key),
      }),
    })
    return grouped.length > 0
      ? grouped.map(({ group, items: groupItems }) => ({
          id: group.id,
          label: group.label,
          items: groupItems,
        }))
      : null
  }, [overflowGroups, overflowGroupThreshold, items, resolvedLabels.allTabs])

  const renderTabIndicator = (item: TabStripItem): ReactNode => (
    <TabIndicatorSlot
      statusTone={item.statusTone}
      statusLabel={item.statusLabel}
      statusClassName="helmx-tab-strip-status"
      dirty={item.dirty}
      dirtyClassName="helmx-tab-strip-dirty"
    />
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
    const closable = item.fixed !== true && onClose !== undefined
    const popoverLeading =
      item.icon !== undefined ? (
        <span className="helmx-tab-strip-popover-leading">
          <HelmxIcon name={item.icon} size={13} />
        </span>
      ) : undefined
    const popoverIndicator = renderTabIndicator(item)

    return (
      <div key={item.key} className="helmx-tab-strip-popover-row">
        <PopoverItem
          active={isActive}
          selected={isActive}
          aria-current={isActive ? 'true' : undefined}
          className="helmx-tab-strip-popover-item"
          icon={popoverLeading}
          trailing={popoverIndicator ?? undefined}
          onClick={() => {
            onActivate(item.key)
            setOverflowOpen(false)
          }}
        >
          <span
            className={joinClass(
              'helmx-tab-strip-popover-label',
              item.preview ? 'is-preview' : undefined,
            )}
          >
            {item.label}
          </span>
        </PopoverItem>
        {closable && (
          <IconButton
            icon="x"
            size="xs"
            variant="ghost"
            label={`${resolvedLabels.close} ${item.label}`}
            className="helmx-tab-strip-popover-close"
            onClick={() => onClose(item.key)}
          />
        )}
      </div>
    )
  }

  return (
    <div
      className={joinClass('helmx-tab-strip', VARIANT_CLASS[variant], className)}
      data-variant={variant}
      data-overflowing={isOverflowing ? 'true' : undefined}
      data-multi-tabs={hasMultipleTabs ? 'true' : undefined}
      data-reordering={isReordering ? 'true' : undefined}
    >
      {hasLeading && <div className="helmx-tab-strip-leading">{leading}</div>}
      <div
        ref={listRef}
        role="tablist"
        tabIndex={-1}
        aria-label={ariaLabel}
        aria-orientation="horizontal"
        className="helmx-tab-strip-list helmx-scroll-fade-x"
        data-overflow-left={overflow.left ? 'true' : undefined}
        data-overflow-right={overflow.right ? 'true' : undefined}
        onKeyDown={handleTabListKeyDown}
        onFocusCapture={handleTabListFocusCapture}
        onBlur={handleTabListBlur}
        onClickCapture={handleListClickCapture}
      >
        {items.map((item, itemIndex) => {
          const isActive = item.key === activeKey
          const isTabStop = item.key === tabStopKey
          const isFixed = item.fixed === true
          const isPreview = item.preview === true
          const isDirty = item.dirty === true
          const hasIndicator = item.statusTone !== undefined || isDirty
          const closable = !isFixed && onClose !== undefined
          const isDragging = draggingKey === item.key
          const isContextMenuOpen = tabContextMenu.isOpenFor(item.key)
          const offsetX = getItemOffsetX(itemIndex)

          return (
            <div
              key={item.key}
              ref={(node) => {
                if (node) {
                  itemRefs.current.set(item.key, node)
                } else {
                  itemRefs.current.delete(item.key)
                }
              }}
              className={joinClass(
                'helmx-tab-strip-item',
                isActive ? 'is-active' : undefined,
                isFixed ? 'is-fixed' : undefined,
                isPreview ? 'is-preview' : undefined,
                isDirty ? 'is-dirty' : undefined,
                hasIndicator ? 'has-indicator' : undefined,
                closable ? 'is-closable' : undefined,
              )}
              style={offsetX !== 0 ? { transform: `translateX(${offsetX}px)` } : undefined}
              data-tab-key={item.key}
              data-active={isActive ? 'true' : undefined}
              data-fixed={isFixed ? 'true' : undefined}
              data-preview={isPreview ? 'true' : undefined}
              data-dirty={isDirty ? 'true' : undefined}
              data-dragging={isDragging ? 'true' : undefined}
              data-context-menu-open={isContextMenuOpen ? 'true' : undefined}
              onContextMenu={(event) => handleItemContextMenu(item, event)}
              onPointerDown={(event) => handleItemPointerDown(item, event)}
              onLostPointerCapture={handleItemLostPointerCapture}
              onMouseDown={(event) => {
                if (event.button === 1 && closable) {
                  event.preventDefault()
                }
              }}
              onAuxClick={(event) => {
                if (event.button === 1 && closable) {
                  event.preventDefault()
                  onClose(item.key)
                }
              }}
            >
              <button
                ref={(node) => {
                  if (node) {
                    tabButtonRefs.current.set(item.key, node)
                  } else {
                    tabButtonRefs.current.delete(item.key)
                  }
                }}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isTabStop ? 0 : -1}
                data-tab-key={item.key}
                title={item.title ?? item.label}
                className="helmx-tab-strip-trigger"
                onClick={() => onActivate(item.key)}
                onDoubleClick={() => {
                  if (isPreview && !isFixed && onPin) {
                    onPin(item.key)
                  }
                }}
              >
                {item.icon !== undefined && (
                  <span className="helmx-tab-strip-icon" aria-hidden="true">
                    <HelmxIcon name={item.icon} size={tabIconSize} />
                  </span>
                )}
                <span className="helmx-tab-strip-label">{item.label}</span>
                {!closable && renderTabIndicator(item)}
              </button>
              {closable && (
                <Tooltip
                  content={
                    isActive && closeShortcut !== undefined && closeShortcut.trim() !== ''
                      ? `${resolvedLabels.close} (${closeShortcut.trim()})`
                      : resolvedLabels.close
                  }
                  side="bottom"
                >
                  <button
                    type="button"
                    className="helmx-tab-strip-close"
                    tabIndex={-1}
                    aria-label={`${resolvedLabels.close} ${item.label}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      onClose(item.key)
                    }}
                  >
                    {hasIndicator && (
                      <span className="helmx-tab-strip-indicator" aria-hidden="true">
                        {renderTabIndicator(item)}
                      </span>
                    )}
                    <span className="helmx-tab-strip-close-icon" aria-hidden="true">
                      <HelmxIcon name="x" size={closeIconSize} />
                    </span>
                  </button>
                </Tooltip>
              )}
            </div>
          )
        })}
      </div>

      {items.length > 0 && (
        <div className="helmx-tab-strip-compact">
          {showCompactBackToFixed && firstFixedItem !== null && (
            <IconButton
              icon="arrow-left"
              size="sm"
              variant="ghost"
              label={firstFixedItem.label}
              title={firstFixedItem.title ?? firstFixedItem.label}
              className="helmx-tab-strip-compact-back"
              onClick={() => onActivate(firstFixedItem.key)}
            />
          )}
          <button
            type="button"
            className="helmx-tab-strip-compact-trigger"
            aria-haspopup="dialog"
            aria-expanded={visible && compactSwitcherOpen}
            aria-label={compactTriggerAriaLabel}
            title={activeStripItem?.title ?? compactTriggerLabel}
            onClick={() => setCompactSwitcherOpen(true)}
          >
            {activeStripItem?.icon !== undefined && (
              <span className="helmx-tab-strip-icon" aria-hidden="true">
                <HelmxIcon name={activeStripItem.icon} size={13} />
              </span>
            )}
            <span
              className={joinClass(
                'helmx-tab-strip-compact-label',
                activeStripItem?.preview ? 'is-preview' : undefined,
              )}
            >
              {compactTriggerLabel}
            </span>
            {activeStripItem !== null && renderTabIndicator(activeStripItem)}
            <span className="helmx-tab-strip-compact-chevron" aria-hidden="true">
              <HelmxIcon name="chevron-down" size={12} />
            </span>
          </button>
          <TabSwitcherDialog
            open={visible && compactSwitcherOpen}
            onOpenChange={setCompactSwitcherOpen}
            title={resolvedLabels.allTabs}
            items={items}
            activeKey={activeKey}
            onActivate={onActivate}
            onClose={onClose}
            onPin={onPin}
            extraSections={compactSections}
            menuItems={compactSwitcherMenuItems}
            labels={{
              closeTab: resolvedLabels.close,
              pin: resolvedLabels.pin,
              moreActions: resolvedLabels.tabActions,
            }}
          />
        </div>
      )}

      {hasAfterList && <div className="helmx-tab-strip-after-list">{afterList}</div>}

      {hasEndCluster && (
        <div className="helmx-tab-strip-end">
          {showOverflowTrigger && (
            <div className="helmx-tab-strip-overflow">
              <Popover open={visible && overflowOpen} onOpenChange={setOverflowOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="helmx-tab-strip-overflow-btn"
                    aria-label={resolvedLabels.allTabs}
                    title={resolvedLabels.allTabs}
                  >
                    <HelmxIcon name="chevron-down" size={12} />
                    <span className="helmx-tab-strip-overflow-count tabular-nums">
                      {items.length}
                    </span>
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  portalled
                  align="end"
                  sideOffset={4}
                  className="helmx-tab-strip-popover"
                >
                  <PopoverHeader
                    title={resolvedLabels.allTabs}
                    subtitle={resolvedLabels.openTabsCount(items.length)}
                    divider
                  />
                  <div
                    ref={overflowNav.containerRef}
                    className="helmx-tab-strip-popover-list"
                    onKeyDown={overflowNav.onKeyDown}
                    onFocusCapture={overflowNav.onFocusCapture}
                  >
                    {resolvedOverflowGroups !== null
                      ? resolvedOverflowGroups.map((group) => (
                          <div
                            key={group.id}
                            className="helmx-tab-strip-popover-group"
                            data-group-id={group.id}
                          >
                            <div className="helmx-tab-strip-popover-group-header">
                              <span className="helmx-tab-strip-popover-group-label">
                                {group.label}
                              </span>
                              <span className="helmx-tab-strip-popover-group-count tabular-nums">
                                {group.items.length}
                              </span>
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

          {stripMenuData !== null && (
            <DropdownMenu
              open={visible && stripMenuOpen}
              onOpenChange={(nextOpen) => {
                if (nextOpen) closeTabContextMenu()
                setStripMenuOpen(nextOpen)
              }}
            >
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="helmx-tab-strip-menu-btn"
                  aria-label={resolvedLabels.tabActions}
                  title={resolvedLabels.tabActions}
                >
                  <HelmxIcon name="more-horizontal" size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent portalled align="end" sideOffset={4}>
                {renderTabMenuSections(
                  stripMenuData,
                  activeKey,
                  resolvedLabels,
                  menuCallbacks,
                  closeStripMenu,
                  closeShortcut,
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {hasTrailing && <div className="helmx-tab-strip-trailing">{trailing}</div>}
        </div>
      )}

      <PointDropdownMenu
        {...tabContextMenu.menuProps}
        point={visible && contextMenuData !== null ? tabContextMenu.point : null}
        aria-label={resolvedLabels.tabActions}
      >
        {contextMenuData !== null &&
          renderTabMenuSections(
            contextMenuData,
            activeKey,
            resolvedLabels,
            menuCallbacks,
            closeTabContextMenu,
            closeShortcut,
          )}
      </PointDropdownMenu>
    </div>
  )
}
