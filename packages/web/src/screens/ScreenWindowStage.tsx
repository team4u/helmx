import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  KeepAliveBoundary, useIsomorphicLayoutEffect,
} from '@helmx/ui'
import {
  useAuthConnection, useGroupedUi, useHelmxExternalStore, usePlugins, useWorkspaceTabs,
} from '../lib/store-context.js'
import { targetToWorkspaceTabKey } from '../shell/workspace-tabs-model.js'
import { FloatedPageNotice, PageFrame } from '../shell/PageFrame.js'
import { usePaneHost, type PanePlacement } from '../shell/pane-host.js'
import { ScreenHost } from './ScreenHost.js'
import { useScreenTabBinding } from './use-screen-tab-binding.js'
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
  const { placements, retained, returnToPage } = usePaneHost()
  const [windows, setWindows] = useState<ReadonlyArray<ScreenWindowEntry>>([])
  const screensLoadedRef = useRef(false)

  const activeTabKey = useMemo(
    () => (activeScreenTarget !== null ? targetToWorkspaceTabKey(activeScreenTarget, groupedUi.screens) : null),
    [activeScreenTarget, groupedUi.screens],
  )

  const { dirtyKeys, busyKeys, openTabKeys } = useMemo(() => {
    const dirty = new Set(retained)
    const busy = new Set<string>()
    const open = new Set(retained)
    for (const tab of workspaceTabs.strip.tabs) {
      open.add(tab.key)
      if (tab.dirty === true) dirty.add(tab.key)
      if (tab.statusTone === 'working' || tab.statusTone === 'blocked') busy.add(tab.key)
    }
    return { dirtyKeys: dirty, busyKeys: busy, openTabKeys: open }
  }, [workspaceTabs.strip.tabs, retained])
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
  const appliedReplacement = useRef<typeof lastReplacedTab>(undefined)
  useIsomorphicLayoutEffect(() => {
    if (!authenticated || !lastReplacedTab || appliedReplacement.current === lastReplacedTab) return
    appliedReplacement.current = lastReplacedTab
    const { fromKey, toKey } = lastReplacedTab
    const target = lastReplacedTab.paneTarget ?? workspaceTabs.targetByKey[toKey]
    if (target?.kind !== 'screen') return
    setWindows((cur) => cur.some((w) => w.tabKey === fromKey)
      ? touchScreenWindows(cur, { tabKey: toKey, target, replaceFromKey: fromKey }, limit, dirtyKeys, busyKeysRef.current) : cur)
  }, [authenticated, lastReplacedTab, workspaceTabs.targetByKey, limit, dirtyKeys])

  useIsomorphicLayoutEffect(() => {
    if (!authenticated || !placements.size) return
    setWindows((cur) => {
      let next = cur
      for (const [tabKey, { target }] of placements) {
        if (target.kind !== 'screen' || tabKey === activeTabKey || next.some((w) => w.tabKey === tabKey)) continue
        next = touchScreenWindows(next, { tabKey, target }, limit, dirtyKeys, busyKeysRef.current)
      }
      return next
    })
  }, [authenticated, placements, limit, dirtyKeys, activeTabKey])

  useIsomorphicLayoutEffect(() => {
    if (!authenticated || activeScreenTarget === null || activeTabKey === null) return
    setWindows((c) =>
      touchScreenWindows(
        c,
        { tabKey: activeTabKey, target: activeScreenTarget },
        limit,
        dirtyKeys,
        busyKeysRef.current,
      ),
    )
  }, [authenticated, activeScreenTarget, activeTabKey, limit, dirtyKeys])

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
      {activeTabKey && placements.has(activeTabKey) && <FloatedPageNotice onReturn={() => returnToPage(activeTabKey)} />}
      {windows.map((entry) => {
        const placement = placements.get(entry.tabKey)
        return <ScreenWindowFrame key={entry.frameId} entry={entry} placement={placement} visible={!!placement || entry.tabKey === activeTabKey} />
      })}
    </div>
  )
}

function ScreenWindowFrame({ entry, visible, placement }: { entry: ScreenWindowEntry; visible: boolean; placement?: PanePlacement }): ReactNode {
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

  const { onTabMetaChange, setBeforeTabClose } = useScreenTabBinding('primary', entry.tabKey)
  const handlePinTab = useCallback(() => externalStore?.actions.pinWorkspaceTab(entry.tabKey), [externalStore, entry.tabKey])
  const handleCloseTab = useCallback((options?: { force?: boolean }) => externalStore?.actions.closeWorkspaceTab(entry.tabKey, options), [externalStore, entry.tabKey])

  return (
    <PageFrame placement={placement}>
      <div
        ref={frameRef}
        className="screen-window-frame"
        data-screen-tab-key={entry.tabKey}
        data-screen-frame-visible={visible ? 'true' : 'false'}
        hidden={!visible}
      >
        <KeepAliveBoundary active={visible}>
          <ScreenHost
            pluginId={entry.target.pluginId}
            screenId={entry.target.screenId}
            targetOverride={placement?.target.kind === 'screen' ? placement.target : entry.target}
            onPaneParams={placement?.setParams}
            visible={visible}
            tabKey={entry.tabKey}
            onTabMetaChange={onTabMetaChange}
            setBeforeTabClose={setBeforeTabClose}
            onPinTab={handlePinTab}
            onCloseTab={placement?.close ?? handleCloseTab}
          />
        </KeepAliveBoundary>
      </div>
    </PageFrame>
  )
}
