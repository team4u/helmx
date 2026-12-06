/**
 * Primary-slot screen window keep-alive stage (`ScreenWindowStage`):
 * - Mounts one `<ScreenWindowFrame>` per kept-alive primary screen tab (bounded LRU pool,
 *   default 8, never evicting active or dirty tabs) and toggles `<KeepAliveBoundary>`
 *   `active` between `true` and `false` on tab switches;
 * - Keeps per-frame dynamic metadata (`onTabMetaChange`) and async close-guard registration
 *   (`setBeforeTabClose`) OUTSIDE `<KeepAliveBoundary>` so they survive `<Activity mode="hidden">`
 *   effect teardown and clean up only on real unmount (tab close / eviction / plugin removal / logout);
 * - Preserves `scrollTop` / `scrollLeft` for all scrollable descendants inside each frame
 *   across `hidden -> visible` flips via capture-phase passive tracking + layout-effect/rAF restore,
 *   skipping descendants inside `[data-activity-scroll="manual"]` that manage scrolling themselves.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  KeepAliveBoundary,
  useIsomorphicLayoutEffect,
  type ScreenBeforeTabCloseHandler,
  type ScreenTabMetaUpdate,
} from '@helmx/ui'
import {
  useAuthConnection,
  useGroupedUi,
  useHelmxExternalStore,
  usePlugins,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { targetToWorkspaceTabKey } from '../shell/workspace-tabs-model.js'
import { ScreenHost } from './ScreenHost.js'
import {
  DEFAULT_SCREEN_WINDOW_LIMIT,
  pruneScreenWindows,
  touchScreenWindows,
  type ScreenResolvedTarget,
  type ScreenWindowEntry,
} from './screen-window-model.js'

export interface ScreenWindowStageProps {
  /** Currently shown primary screen target; null while the primary target is not a screen. */
  activeScreenTarget: ScreenResolvedTarget | null
  /** Bounded keep-alive capacity; active and dirty windows are never evicted. */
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
    () =>
      activeScreenTarget !== null
        ? targetToWorkspaceTabKey(activeScreenTarget, groupedUi.screens)
        : null,
    [activeScreenTarget, groupedUi.screens],
  )

  const dirtyKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const tab of workspaceTabs.strip.tabs) {
      if (tab.dirty === true) keys.add(tab.key)
    }
    return keys
  }, [workspaceTabs.strip.tabs])

  const busyKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const tab of workspaceTabs.strip.tabs) {
      if (tab.statusTone === 'working' || tab.statusTone === 'blocked') {
        keys.add(tab.key)
      }
    }
    return keys
  }, [workspaceTabs.strip.tabs])
  const busyKeysRef = useRef(busyKeys)
  busyKeysRef.current = busyKeys

  const openTabKeys = useMemo(
    () => new Set(workspaceTabs.strip.tabs.map((tab) => tab.key)),
    [workspaceTabs.strip.tabs],
  )

  const validScreenCoords = useMemo(
    () => new Set(groupedUi.screens.map((entry) => `${entry.pluginId}/${entry.spec.id}`)),
    [groupedUi.screens],
  )

  // Drop the entire screen pool immediately on logout.
  useIsomorphicLayoutEffect(() => {
    if (authenticated) return
    screensLoadedRef.current = false
    setWindows((current) => (current.length === 0 ? current : []))
  }, [authenticated])

  // Insert or refresh the active screen window before paint so there is never an empty flash.
  useIsomorphicLayoutEffect(() => {
    if (!authenticated || activeScreenTarget === null || activeTabKey === null) return
    setWindows((current) =>
      touchScreenWindows(
        current,
        { tabKey: activeTabKey, target: activeScreenTarget },
        limit,
        dirtyKeys,
        busyKeysRef.current,
      ),
    )
  }, [authenticated, activeScreenTarget, activeTabKey, limit, dirtyKeys])

  // Prune closed tabs and disabled/removed plugin screens immediately.
  useIsomorphicLayoutEffect(() => {
    if (!authenticated) return
    if (groupedUi.screens.length > 0 || plugins.length > 0 || kernelBootId !== null) {
      screensLoadedRef.current = true
    }
    setWindows((current) =>
      pruneScreenWindows(current, {
        openTabKeys,
        activeTabKey,
        validScreenCoords,
        screensLoaded: screensLoadedRef.current,
      }),
    )
  }, [authenticated, openTabKeys, activeTabKey, validScreenCoords, groupedUi.screens.length, plugins.length, kernelBootId])

  return (
    <div
      className={activeScreenTarget === null ? 'screen-window-stage is-idle' : 'screen-window-stage'}
      data-screen-windows={windows.length}
    >
      {windows.map((entry) => (
        <ScreenWindowFrame
          key={entry.tabKey}
          entry={entry}
          visible={entry.tabKey === activeTabKey}
        />
      ))}
    </div>
  )
}

interface ScreenWindowFrameProps {
  entry: ScreenWindowEntry
  visible: boolean
}

function ScreenWindowFrame({ entry, visible }: ScreenWindowFrameProps): ReactNode {
  const externalStore = useHelmxExternalStore()
  const frameRef = useRef<HTMLDivElement | null>(null)
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  // Generic per-descendant scroll position preservation across <Activity mode="hidden"> flips.
  const scrollPositionsRef = useRef<Map<HTMLElement, { top: number; left: number }>>(new Map())
  const restoringScrollRef = useRef(false)
  const userScrolledSinceShowRef = useRef(false)
  const prevVisibleRef = useRef(visible)

  useEffect(() => {
    const frameEl = frameRef.current
    if (frameEl === null) return
    const handleScroll = (event: Event): void => {
      if (!visibleRef.current || restoringScrollRef.current) return
      const target = event.target
      if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return
      if (!frameEl.contains(target)) return
      if (target.closest('[data-activity-scroll="manual"]') !== null) return
      userScrolledSinceShowRef.current = true
      scrollPositionsRef.current.set(target, {
        top: target.scrollTop,
        left: target.scrollLeft,
      })
    }
    frameEl.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    return () => {
      frameEl.removeEventListener('scroll', handleScroll, { capture: true })
    }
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
      if (!visibleRef.current || userScrolledSinceShowRef.current) return
      restoreAll()
    })
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [visible])

  // Metadata and async close-guard bridge lives OUTSIDE <Activity>, so hiding the frame
  // preserves dirty state, title, icon, status light, and close guards; only real unmount cleans them up.
  const tabMetaRef = useRef<ScreenTabMetaUpdate | null>(null)
  const beforeCloseRef = useRef<ScreenBeforeTabCloseHandler | null>(null)
  const frameMountedRef = useRef(true)

  const handleTabMetaChange = useCallback(
    (meta: ScreenTabMetaUpdate) => {
      if (!frameMountedRef.current) return
      tabMetaRef.current = meta
      externalStore?.setWorkspaceTabDynamicMeta(entry.tabKey, meta)
    },
    [externalStore, entry.tabKey],
  )

  const handleSetBeforeTabClose = useCallback(
    (handler: ScreenBeforeTabCloseHandler | null) => {
      if (!frameMountedRef.current) return
      beforeCloseRef.current = handler
      externalStore?.registerWorkspaceTabCloseGuard(entry.tabKey, handler)
    },
    [externalStore, entry.tabKey],
  )

  const handlePinTab = useCallback(() => {
    externalStore?.actions.pinWorkspaceTab(entry.tabKey)
  }, [externalStore, entry.tabKey])

  const handleCloseTab = useCallback(
    (options?: { force?: boolean }) => {
      externalStore?.actions.closeWorkspaceTab(entry.tabKey, options)
    },
    [externalStore, entry.tabKey],
  )

  useEffect(() => {
    frameMountedRef.current = true
    if (tabMetaRef.current !== null) {
      externalStore?.setWorkspaceTabDynamicMeta(entry.tabKey, tabMetaRef.current)
    }
    if (beforeCloseRef.current !== null) {
      externalStore?.registerWorkspaceTabCloseGuard(entry.tabKey, beforeCloseRef.current)
    }
    return () => {
      frameMountedRef.current = false
      externalStore?.setWorkspaceTabDynamicMeta(entry.tabKey, null)
      externalStore?.registerWorkspaceTabCloseGuard(entry.tabKey, null)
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
