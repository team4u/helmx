import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  KeepAliveBoundary, useIsomorphicLayoutEffect,
  type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate,
} from '@helmx/ui'
import {
  useAuthConnection, useGroupedUi, useHelmxExternalStore, usePlugins, useWorkspaceTabs,
} from '../lib/store-context.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { targetToWorkspaceTabKey } from '../shell/workspace-tabs-model.js'
import { ScreenHost } from './ScreenHost.js'
import {
  DEFAULT_SCREEN_WINDOW_LIMIT, pruneScreenWindows, touchScreenWindows,
  type ScreenResolvedTarget, type ScreenWindowEntry,
} from './screen-window-model.js'

export interface ScreenWindowStageProps {
  activeScreenTarget: ScreenResolvedTarget | null
  limit?: number
}

export function ScreenWindowStage({
  activeScreenTarget,
  limit = DEFAULT_SCREEN_WINDOW_LIMIT,
}: ScreenWindowStageProps): ReactNode {
  const { authenticated, kernelBootId } = useAuthConnection()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const workspaceTabs = useWorkspaceTabs()
  const [windows, setWindows] = useState<ReadonlyArray<ScreenWindowEntry>>([])
  const screensLoadedRef = useRef(false)

  const activeTabKey = useMemo(
    () => (activeScreenTarget !== null ? targetToWorkspaceTabKey(activeScreenTarget, groupedUi.screens) : null),
    [activeScreenTarget, groupedUi.screens],
  )

  const { dirtyKeys, busyKeys, openTabKeys } = useMemo(() => {
    const dirty = new Set<string>()
    const busy = new Set<string>()
    const open = new Set<string>()
    for (const tab of workspaceTabs.strip.tabs) {
      open.add(tab.key)
      if (tab.dirty === true) dirty.add(tab.key)
      if (tab.statusTone === 'working' || tab.statusTone === 'blocked') busy.add(tab.key)
    }
    return { dirtyKeys: dirty, busyKeys: busy, openTabKeys: open }
  }, [workspaceTabs.strip.tabs])
  const busyKeysRef = useRef(busyKeys)
  busyKeysRef.current = busyKeys

  const validScreenCoords = useMemo(
    () => new Set(groupedUi.screens.map((e) => `${e.pluginId}/${e.spec.id}`)),
    [groupedUi.screens],
  )

  useIsomorphicLayoutEffect(() => {
    if (authenticated) return
    screensLoadedRef.current = false
    setWindows((c) => (c.length === 0 ? c : []))
  }, [authenticated])

  const lastReplacedTab = workspaceTabs.lastReplacedTab
  const replaceFromKey =
    lastReplacedTab !== undefined && lastReplacedTab.toKey === activeTabKey
      ? lastReplacedTab.fromKey
      : undefined

  useIsomorphicLayoutEffect(() => {
    if (!authenticated || activeScreenTarget === null || activeTabKey === null) return
    setWindows((c) =>
      touchScreenWindows(
        c,
        { tabKey: activeTabKey, target: activeScreenTarget, ...(replaceFromKey !== undefined ? { replaceFromKey } : {}) },
        limit,
        dirtyKeys,
        busyKeysRef.current,
      ),
    )
  }, [authenticated, activeScreenTarget, activeTabKey, replaceFromKey, limit, dirtyKeys])

  useIsomorphicLayoutEffect(() => {
    if (!authenticated) return
    if (groupedUi.screens.length > 0 || plugins.length > 0 || kernelBootId !== null) screensLoadedRef.current = true
    setWindows((c) => pruneScreenWindows(c, { openTabKeys, activeTabKey, validScreenCoords, screensLoaded: screensLoadedRef.current }))
  }, [authenticated, openTabKeys, activeTabKey, validScreenCoords, groupedUi.screens.length, plugins.length, kernelBootId])

  return (
    <div
      className={activeScreenTarget === null ? 'screen-window-stage is-idle' : 'screen-window-stage'}
      data-screen-windows={windows.length}
    >
      {windows.map((entry) => (
        <ScreenWindowFrame key={entry.frameId} entry={entry} visible={entry.tabKey === activeTabKey} />
      ))}
    </div>
  )
}

function ScreenWindowFrame({ entry, visible }: { entry: ScreenWindowEntry; visible: boolean }): ReactNode {
  const externalStore = useHelmxExternalStore()
  const frameRef = useRef<HTMLDivElement | null>(null)
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  const scrollPositionsRef = useRef(new Map<HTMLElement, { top: number; left: number }>())
  const restoringScrollRef = useRef(false)
  const userScrolledSinceShowRef = useRef(false)
  const prevVisibleRef = useRef(visible)

  useEffect(() => {
    const frameEl = frameRef.current
    if (frameEl === null) return
    const handleScroll = (event: Event): void => {
      if (!visibleRef.current || restoringScrollRef.current) return
      const target = event.target
      if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement) || !frameEl.contains(target)) return
      if (target.closest('[data-activity-scroll="manual"]') !== null) return
      userScrolledSinceShowRef.current = true
      scrollPositionsRef.current.set(target, { top: target.scrollTop, left: target.scrollLeft })
    }
    frameEl.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    return () => frameEl.removeEventListener('scroll', handleScroll, { capture: true })
  }, [])

  useIsomorphicLayoutEffect(() => {
    const wasVisible = prevVisibleRef.current
    prevVisibleRef.current = visible
    if (wasVisible || !visible) return
    userScrolledSinceShowRef.current = false
    const restoreAll = (): void => {
      if (scrollPositionsRef.current.size === 0) return
      restoringScrollRef.current = true
      try {
        for (const [el, pos] of scrollPositionsRef.current.entries()) {
          if (!el.isConnected || el.closest('[data-activity-scroll="manual"]') !== null) {
            scrollPositionsRef.current.delete(el)
            continue
          }
          el.scrollTop = pos.top
          el.scrollLeft = pos.left
        }
      } finally {
        restoringScrollRef.current = false
      }
    }
    restoreAll()
    if (typeof requestAnimationFrame !== 'function') return
    const rafId = requestAnimationFrame(() => {
      if (visibleRef.current && !userScrolledSinceShowRef.current) restoreAll()
    })
    return () => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId) }
  }, [visible])

  // Metadata and close-guard bridge lives outside <Activity> so hiding preserves them until real unmount.
  // A binding is scoped to one tab key: `replaceTarget` keeps this frame mounted and only swaps the key, so the
  // outgoing binding is torn down (and its store entries released) before the child <Screen> publishes for the new
  // one. The new binding is therefore live when that publish lands, which is what keeps a renamed document from
  // inheriting the previous key's stale title / dirty state / close guard.
  const [binding] = useState(() => ({
    key: entry.tabKey, store: externalStore as HelmxExternalStore | null, live: false,
    meta: null as ScreenTabMetaUpdate | null, guard: null as ScreenBeforeTabCloseHandler | null,
  }))

  const handleTabMetaChange = useCallback((meta: ScreenTabMetaUpdate) => {
    binding.meta = meta
    if (binding.live) binding.store?.setWorkspaceTabDynamicMeta(binding.key, meta)
  }, [])

  const handleSetBeforeTabClose = useCallback((handler: ScreenBeforeTabCloseHandler | null) => {
    binding.guard = handler
    if (binding.live) binding.store?.registerWorkspaceTabCloseGuard(binding.key, handler)
  }, [])

  const handlePinTab = useCallback(() => externalStore?.actions.pinWorkspaceTab(entry.tabKey), [externalStore, entry.tabKey])
  const handleCloseTab = useCallback((options?: { force?: boolean }) => externalStore?.actions.closeWorkspaceTab(entry.tabKey, options), [externalStore, entry.tabKey])

  useIsomorphicLayoutEffect(() => {
    if (binding.key !== entry.tabKey || binding.store !== externalStore) {
      binding.key = entry.tabKey
      binding.store = externalStore
      binding.meta = null
      binding.guard = null
    }
    binding.live = true
    if (binding.meta !== null) externalStore?.setWorkspaceTabDynamicMeta(entry.tabKey, binding.meta)
    if (binding.guard !== null) externalStore?.registerWorkspaceTabCloseGuard(entry.tabKey, binding.guard)
    return () => {
      binding.live = false
      binding.store?.setWorkspaceTabDynamicMeta(binding.key, null)
      binding.store?.registerWorkspaceTabCloseGuard(binding.key, null)
    }
  }, [externalStore, entry.tabKey])

  return (
    <div
      ref={frameRef}
      className="screen-window-frame"
      data-screen-tab-key={entry.tabKey}
      data-screen-frame-visible={visible ? 'true' : 'false'}
      hidden={!visible}
    >
      <KeepAliveBoundary active={visible}>
        <ScreenHost
          pluginId={entry.pluginId}
          screenId={entry.screenId}
          targetOverride={entry.target}
          visible={visible}
          tabKey={entry.tabKey}
          onTabMetaChange={handleTabMetaChange}
          setBeforeTabClose={handleSetBeforeTabClose}
          onPinTab={handlePinTab}
          onCloseTab={handleCloseTab}
        />
      </KeepAliveBoundary>
    </div>
  )
}
