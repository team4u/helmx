/**
 * Host-provided screen shell context (types + context only, Fast Refresh friendly).
 *
 * Provided solely by the host ScreenHost around mounted full-screen plugin views
 * so `<Screen>` knows a top bar (`.pane-topbar`) is already rendered by the host
 * and omits its duplicate `.screen-title` (and collapses `.screen-header` when no
 * subtitle or actions remain) structurally rather than via CSS `:has()` hiding.
 * The host may additionally expose its top bar `.pane-actions` DOM slot so a
 * hosted `<Screen actions>` cluster lands in the top bar next to the host split
 * controls (same place the Web centers put their header actions) instead of an
 * extra row below it.
 */
import { createContext, useContext, useMemo } from 'react'

export interface ScreenHostState {
  readonly hosted: boolean
  /**
   * DOM node of the host top bar actions slot. A hosted `<Screen actions>` portals
   * its action cluster here (the React tree stays inside the plugin, so plugin
   * context and scoped CSS keep working). `undefined`/`null` → inline header.
   */
  readonly headerActionsSlot?: HTMLElement | null
  /**
   * DOM node of the host toolbar slot directly below `.pane-topbar` and above
   * `.screen-host-body`. A hosted `<Screen toolbar>` portals its hairline toolbar
   * bar here so it stays fixed while the stage body scrolls; `undefined`/`null`
   * falls back to sticky inline rendering (SSR-safe).
   */
  readonly toolbarSlot?: HTMLElement | null
  /**
   * DOM node of the host left sidebar plugin slot (`.sidebar-plugin-slot`).
   * Provided ONLY on the primary screen (`!isSplit`) so a hosted `<Screen sidebar>`
   * portals its navigation tree into the host `.sidebar-context` instead of
   * rendering a nested third sidebar; `undefined`/`null` in split-pane, standalone,
   * or SSR mounts.
   */
  readonly sidebarSlot?: HTMLDivElement | null
  /**
   * Owning plugin ID stamped on the portalled sidebar wrapper (`data-plugin-id`)
   * so compiled `:where([data-plugin-id="..."])` plugin CSS keeps matching inside
   * `<aside class="helmx-sidebar">` (a DOM sibling outside `.helmx-main-stage`).
   */
  readonly sidebarPluginId?: string
  /**
   * Invoked by `<Screen>` when it claims or releases the host sidebar slot
   * (cleaned up with `false` on unmount).
   */
  readonly onSidebarClaimChange?: (claimed: boolean, label?: string) => void
  /**
   * Dismisses the mobile navigation drawer after an item inside the portalled
   * sidebar is selected (items may also set `data-sidebar-nav-close="true"`).
   */
  readonly closeMobileSidebar?: () => void
}

export interface ScreenSidebarHostedState {
  /** True when the enclosing primary ScreenHost provides a live sidebar portal slot. */
  readonly hosted: boolean
  /** Optional host callback to close the mobile navigation drawer after item selection. */
  readonly closeMobileSidebar?: () => void
}

const DEFAULT_SCREEN_HOST_STATE: ScreenHostState = Object.freeze({ hosted: false })

/** Provided by the host ScreenHost only (never part of plugin-facing UI_SHARED_EXPORTS). */
export const ScreenHostContext = createContext<ScreenHostState>(DEFAULT_SCREEN_HOST_STATE)

/** Read the host screen shell state (hosted flag + optional top bar / toolbar / sidebar slots). */
export function useScreenHost(): ScreenHostState {
  return useContext(ScreenHostContext)
}

/**
 * Reports whether the enclosing `<Screen>` has an active host left-sidebar portal slot
 * (true on primary screen mounts; false in split-pane, standalone, or SSR).
 * Lets tree-based plugin screens omit their inline fallback sidebar when portalled
 * into the host sidebar.
 */
export function useScreenSidebarHosted(): ScreenSidebarHostedState {
  const { hosted, sidebarSlot, closeMobileSidebar } = useScreenHost()
  const sidebarHosted = hosted && sidebarSlot != null
  return useMemo<ScreenSidebarHostedState>(
    () =>
      closeMobileSidebar !== undefined
        ? { hosted: sidebarHosted, closeMobileSidebar }
        : { hosted: sidebarHosted },
    [sidebarHosted, closeMobileSidebar],
  )
}
