/**
 * Quiet Surface dynamic `<TabStrip>` primitive (`@helmx/ui`).
 *
 * Shared by both the host workspace (`variant="workspace"`, 32px) and panel/plugin
 * divider bars (`variant="panel"`, 36px aligned with `Tabs(variant="underline")`):
 * - WAI-ARIA `role="tablist"` with horizontal roving keyboard navigation
 *   (`ArrowLeft`/`ArrowRight`/`Home`/`End`) across `<button role="tab">` triggers
 *   and zero nested `<button>` elements;
 * - VS Code-style italic preview slots with double-click pin (`onPin`), dirty dot
 *   (`●`) transitioning to `×` on hover/focus-within inside `@media (hover: hover)`
 *   while keeping clear touch targets under `@media (hover: none)`;
 * - Middle-click close (`button === 1`), right-click context menu & strip actions
 *   `<DropdownMenu>`, and an overflow / narrow-pane "All open tabs" `<Popover>`;
 * - Never binds browser-reserved `Mod+W` / `Ctrl+W`;
 * - SSR `renderToString` safe and Fast Refresh compliant (exports components + TS types only).
 */
import {
  Fragment,
  isValidElement,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './DropdownMenu.js'
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverTrigger,
} from './Popover.js'
import type { TabStripItem, TabStripTone } from './tab-strip-model.js'

export type { TabStripItem, TabStripTone }

export type TabStripVariant = 'workspace' | 'panel'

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
  /** `'workspace'`: 32px top workspace strip; `'panel'`: 36px container divider strip aligned with `Tabs(variant="underline")` baseline. */
  variant?: TabStripVariant
  ariaLabel: string
  onActivate: (key: string) => void
  /** Double-click on a preview tab or Pin action in the tab menu. */
  onPin?: (key: string) => void
  /** Close button, middle-click (`button === 1`), or Close menu action on non-fixed tabs. */
  onClose?: (key: string) => void
  onCloseOthers?: (key: string) => void
  onCloseToRight?: (key: string) => void
  onCloseAll?: () => void
  /** Optional custom menu items rendered before built-in Pin/Close/batch items in per-tab right-click & active-tab menus. */
  renderContextMenuItems?: (item: TabStripItem, closeMenu: () => void) => ReactNode
  /** Right-aligned compact actions slot (e.g. Edit/Save/Delete or `+`). */
  trailing?: ReactNode
  /** Localized labels (defaults in English). */
  labels?: TabStripLabels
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

const STATUS_TONE_CLASS: Record<TabStripTone, string> = {
  neutral: 'helmx-tab-strip-status-neutral',
  accent: 'helmx-tab-strip-status-accent',
  ok: 'helmx-tab-strip-status-ok',
  warn: 'helmx-tab-strip-status-warn',
  err: 'helmx-tab-strip-status-err',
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

function hasRenderableMenuItems(node: ReactNode): boolean {
  if (node === undefined || node === null || typeof node === 'boolean') return false
  if (typeof node === 'string') return node.trim() !== ''
  if (Array.isArray(node)) {
    return node.some((child) => hasRenderableMenuItems(child))
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
    return hasRenderableMenuItems(node.props.children)
  }
  return true
}

function renderTabMenuItems(
  menu: ComputedTabMenu,
  labels: ResolvedTabStripLabels,
  callbacks: MenuCallbacks,
  onActionDone?: () => void,
): ReactNode {
  const hasPrimarySection = menu.canPin || menu.showClose
  const hasBatchSection = menu.showCloseOthers || menu.showCloseToRight || menu.showCloseAll
  const key = menu.target.key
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

export function TabStrip({
  items,
  activeKey,
  variant = 'panel',
  ariaLabel,
  onActivate,
  onPin,
  onClose,
  onCloseOthers,
  onCloseToRight,
  onCloseAll,
  renderContextMenuItems,
  trailing,
  labels,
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

  const [overflow, setOverflow] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  })
  const [rovingKey, setRovingKey] = useState<string | null>(null)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [stripMenuOpen, setStripMenuOpen] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ key: string; x: number; y: number } | null>(null)
  const lastContextKeyRef = useRef<string | null>(null)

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

  const itemsLayoutKey = useMemo(
    () => items.map((item) => `${item.key}\u001f${item.label}`).join('\u001e'),
    [items],
  )

  const syncOverflow = useCallback(() => {
    const el = listRef.current
    if (el === null) return
    const left = el.scrollLeft > 2
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  useEffect(() => {
    const el = listRef.current
    if (el === null) return
    syncOverflow()
    el.addEventListener('scroll', syncOverflow, { passive: true })
    const hasWindow = typeof window !== 'undefined'
    if (hasWindow) {
      window.addEventListener('resize', syncOverflow)
    }
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncOverflow) : null
    ro?.observe(el)
    return () => {
      el.removeEventListener('scroll', syncOverflow)
      if (hasWindow) {
        window.removeEventListener('resize', syncOverflow)
      }
      ro?.disconnect()
    }
  }, [syncOverflow, itemsLayoutKey])

  const focusTabButton = useCallback((key: string) => {
    const btn = tabButtonRefs.current.get(key)
    if (btn) {
      btn.focus()
      if (typeof btn.scrollIntoView === 'function') {
        btn.scrollIntoView({ inline: 'nearest', block: 'nearest' })
      }
    }
  }, [])

  const handleTabListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        event.defaultPrevented ||
        event.nativeEvent.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return
      }
      const key = event.key
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') {
        return
      }
      if (items.length === 0) return

      const targetEl = event.target instanceof Element ? event.target.closest('[role="tab"]') : null
      if (targetEl === null || !event.currentTarget.contains(targetEl)) return

      const currentKey = targetEl.getAttribute('data-tab-key')
      const currentIdx = items.findIndex((item) => item.key === currentKey)
      if (currentIdx === -1) return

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
    [items, focusTabButton],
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
  const closeContextMenu = useCallback(() => setContextMenu(null), [])

  const contextMenuData = useMemo(() => {
    if (contextMenu === null) return null
    const target = items.find((item) => item.key === contextMenu.key)
    if (target === undefined) return null
    const builtIn = computeTabMenu(items, contextMenu.key, menuCallbacks)
    const custom = renderContextMenuItems ? renderContextMenuItems(target, closeContextMenu) : null
    const hasCustom = hasRenderableMenuItems(custom)
    if (builtIn === null && !hasCustom) return null
    return {
      target,
      builtIn,
      custom,
      hasCustom,
    }
  }, [contextMenu, items, menuCallbacks, renderContextMenuItems, closeContextMenu])

  const hasStripBatchActions = Boolean(onCloseOthers || onCloseToRight || onCloseAll)
  const activeStripItem = useMemo(
    () => (defaultStopKey !== '' ? (items.find((item) => item.key === defaultStopKey) ?? null) : null),
    [items, defaultStopKey],
  )
  const stripMenuData = useMemo(() => {
    if (activeStripItem === null) return null
    const builtIn = computeTabMenu(items, activeStripItem.key, menuCallbacks)
    const custom = renderContextMenuItems ? renderContextMenuItems(activeStripItem, closeStripMenu) : null
    const hasCustom = hasRenderableMenuItems(custom)
    const hasActionableBuiltIn =
      builtIn !== null &&
      hasStripBatchActions &&
      (builtIn.canPin ||
        builtIn.showClose ||
        builtIn.canCloseOthers ||
        builtIn.canCloseToRight ||
        builtIn.canCloseAll)
    if (!hasCustom && !hasActionableBuiltIn) return null
    return {
      target: activeStripItem,
      builtIn,
      custom,
      hasCustom,
    }
  }, [
    activeStripItem,
    items,
    menuCallbacks,
    renderContextMenuItems,
    closeStripMenu,
    hasStripBatchActions,
    stripMenuOpen,
  ])

  useEffect(() => {
    if (stripMenuData === null && stripMenuOpen) {
      setStripMenuOpen(false)
    }
  }, [stripMenuData, stripMenuOpen])

  useEffect(() => {
    if (contextMenu !== null && contextMenuData === null) {
      setContextMenu(null)
    }
  }, [contextMenu, contextMenuData])

  const handleTabContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, key: string) => {
      const target = items.find((item) => item.key === key)
      if (target === undefined) return
      const builtIn = computeTabMenu(items, key, menuCallbacks)
      const custom = renderContextMenuItems ? renderContextMenuItems(target, closeContextMenu) : null
      if (builtIn === null && !hasRenderableMenuItems(custom)) return
      event.preventDefault()
      lastContextKeyRef.current = key
      setContextMenu({ key, x: event.clientX, y: event.clientY })
    },
    [items, menuCallbacks, renderContextMenuItems, closeContextMenu],
  )

  const showOverflowTrigger = isOverflowing || hasMultipleTabs
  const hasTrailing = trailing !== undefined && trailing !== null && trailing !== false
  const hasEndCluster = showOverflowTrigger || stripMenuData !== null || hasTrailing

  return (
    <div
      className={joinClass('helmx-tab-strip', VARIANT_CLASS[variant], className)}
      data-variant={variant}
      data-overflowing={isOverflowing ? 'true' : undefined}
      data-multi-tabs={hasMultipleTabs ? 'true' : undefined}
    >
      <div
        ref={listRef}
        role="tablist"
        tabIndex={-1}
        aria-label={ariaLabel}
        aria-orientation="horizontal"
        className="helmx-tab-strip-list"
        data-overflow-left={overflow.left ? 'true' : undefined}
        data-overflow-right={overflow.right ? 'true' : undefined}
        onKeyDown={handleTabListKeyDown}
        onFocusCapture={handleTabListFocusCapture}
        onBlur={handleTabListBlur}
      >
        {items.map((item) => {
          const isActive = item.key === activeKey
          const isTabStop = item.key === tabStopKey
          const isFixed = item.fixed === true
          const isPreview = item.preview === true
          const isDirty = item.dirty === true
          const closable = !isFixed && onClose !== undefined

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
                closable ? 'is-closable' : undefined,
              )}
              data-tab-key={item.key}
              data-active={isActive ? 'true' : undefined}
              data-fixed={isFixed ? 'true' : undefined}
              data-preview={isPreview ? 'true' : undefined}
              data-dirty={isDirty ? 'true' : undefined}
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
              onContextMenu={(event) => handleTabContextMenu(event, item.key)}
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
                {item.statusTone !== undefined && (
                  <span
                    className={joinClass(
                      'helmx-tab-strip-status',
                      STATUS_TONE_CLASS[item.statusTone],
                      item.statusPulse ? 'is-pulsing' : undefined,
                    )}
                    aria-hidden="true"
                  />
                )}
                {item.icon !== undefined && (
                  <span className="helmx-tab-strip-icon" aria-hidden="true">
                    <HelmxIcon name={item.icon} size={13} />
                  </span>
                )}
                <span className="helmx-tab-strip-label">{item.label}</span>
                {isDirty && !closable && (
                  <span className="helmx-tab-strip-dirty" aria-hidden="true" />
                )}
              </button>
              {closable && (
                <button
                  type="button"
                  className="helmx-tab-strip-close"
                  tabIndex={isTabStop ? 0 : -1}
                  aria-label={`${resolvedLabels.close} ${item.label}`}
                  title={resolvedLabels.close}
                  onClick={(event) => {
                    event.stopPropagation()
                    onClose(item.key)
                  }}
                >
                  {isDirty && <span className="helmx-tab-strip-dirty" aria-hidden="true" />}
                  <span className="helmx-tab-strip-close-icon" aria-hidden="true">
                    <HelmxIcon name="x" size={12} />
                  </span>
                </button>
              )}
            </div>
          )
        })}
      </div>

      {hasEndCluster && (
        <div className="helmx-tab-strip-end">
          {showOverflowTrigger && (
            <div className="helmx-tab-strip-overflow">
              <Popover open={overflowOpen} onOpenChange={setOverflowOpen}>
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
                  <div className="helmx-tab-strip-popover-list">
                    {items.map((item) => {
                      const isActive = item.key === activeKey
                      const closable = item.fixed !== true && onClose !== undefined
                      const leading =
                        item.statusTone !== undefined || item.icon !== undefined ? (
                          <span className="helmx-tab-strip-popover-leading">
                            {item.statusTone !== undefined && (
                              <span
                                className={joinClass(
                                  'helmx-tab-strip-status',
                                  STATUS_TONE_CLASS[item.statusTone],
                                  item.statusPulse ? 'is-pulsing' : undefined,
                                )}
                                aria-hidden="true"
                              />
                            )}
                            {item.icon !== undefined && <HelmxIcon name={item.icon} size={13} />}
                          </span>
                        ) : undefined

                      return (
                        <div key={item.key} className="helmx-tab-strip-popover-row">
                          <PopoverItem
                            active={isActive}
                            selected={isActive}
                            className="helmx-tab-strip-popover-item"
                            icon={leading}
                            trailing={
                              item.dirty ? (
                                <span className="helmx-tab-strip-dirty" aria-hidden="true" />
                              ) : undefined
                            }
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
                    })}
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          )}

          {stripMenuData !== null && (
            <DropdownMenu open={stripMenuOpen} onOpenChange={setStripMenuOpen}>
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
                {stripMenuData.hasCustom && stripMenuData.custom}
                {stripMenuData.hasCustom && stripMenuData.builtIn !== null && <DropdownMenuSeparator />}
                {stripMenuData.builtIn !== null &&
                  renderTabMenuItems(stripMenuData.builtIn, resolvedLabels, menuCallbacks, closeStripMenu)}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {hasTrailing && <div className="helmx-tab-strip-trailing">{trailing}</div>}
        </div>
      )}

      {contextMenuData !== null && contextMenu !== null && (
        <DropdownMenu
          open
          onOpenChange={(open) => {
            if (!open) setContextMenu(null)
          }}
        >
          <DropdownMenuTrigger asChild>
            <span
              className="helmx-tab-strip-context-anchor"
              style={{ left: contextMenu.x, top: contextMenu.y }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            portalled
            align="start"
            side="bottom"
            sideOffset={2}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const targetKey = lastContextKeyRef.current
              if (targetKey && tabButtonRefs.current.has(targetKey)) {
                focusTabButton(targetKey)
              } else if (defaultStopKey !== '') {
                focusTabButton(defaultStopKey)
              }
            }}
          >
            {contextMenuData.hasCustom && contextMenuData.custom}
            {contextMenuData.hasCustom && contextMenuData.builtIn !== null && <DropdownMenuSeparator />}
            {contextMenuData.builtIn !== null &&
              renderTabMenuItems(
                contextMenuData.builtIn,
                resolvedLabels,
                menuCallbacks,
                closeContextMenu,
              )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
