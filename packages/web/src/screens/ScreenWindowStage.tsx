import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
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
  const touch = useCallback((current: readonly ScreenWindowEntry[], tabKey: string, target: ScreenResolvedTarget, replaceFromKey?: string) =>
    touchScreenWindows(current, { tabKey, target, replaceFromKey }, limit, dirtyKeys, busyKeys), [limit, dirtyKeys, busyKeys])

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
      ? touch(cur, toKey, target, fromKey) : cur)
  }, [authenticated, lastReplacedTab, workspaceTabs.targetByKey, touch])

  useIsomorphicLayoutEffect(() => {
    if (!authenticated || !placements.size) return
    setWindows((cur) => {
      let next = cur
      for (const [tabKey, { target }] of placements) {
        if (target.kind !== 'screen' || tabKey === activeTabKey || next.some((w) => w.tabKey === tabKey)) continue
        next = touch(next, tabKey, target)
      }
      return next
    })
  }, [authenticated, placements, touch, activeTabKey])

  useIsomorphicLayoutEffect(() => {
    if (!authenticated || activeScreenTarget === null || activeTabKey === null) return
    setWindows((current) => touch(current, activeTabKey, activeScreenTarget))
  }, [authenticated, activeScreenTarget, activeTabKey, touch])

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
  const scrollPositions = useRef(new Map<HTMLElement, { top: number; left: number }>())

  useIsomorphicLayoutEffect(() => {
    const frame = frameRef.current
    if (!visible || !frame) return
    const positions = scrollPositions.current
    const manual = (el: HTMLElement) => el.closest('[data-activity-scroll="manual"]') !== null
    let restoring = false
    let scrolled = false
    const remember = ({ target }: Event) => {
      if (restoring || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement) || !frame.contains(target) || manual(target)) return
      scrolled = true
      positions.set(target, { top: target.scrollTop, left: target.scrollLeft })
    }
    const restore = () => {
      if (scrolled) return
      restoring = true
      try {
        for (const [el, pos] of positions) {
          if (!el.isConnected || manual(el)) positions.delete(el)
          else {
            el.scrollTop = pos.top
            el.scrollLeft = pos.left
          }
        }
      } finally {
        restoring = false
      }
    }
    restore()
    frame.addEventListener('scroll', remember, { capture: true, passive: true })
    // Layout can grow after Activity resumes. Never override a user scroll in the interim.
    const raf = positions.size && typeof requestAnimationFrame === 'function' ? requestAnimationFrame(restore) : undefined
    return () => {
      scrolled = true
      if (raf !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      frame.removeEventListener('scroll', remember, { capture: true })
    }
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
