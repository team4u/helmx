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
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { HelmxIconName } from './icons.js'
import type { StatusLightTone } from './primitives/status-light-model.js'

/** Dynamic metadata pushed by a hosted `<Screen>` up to its enclosing workspace tab & topbar. */
export interface ScreenTabMetaUpdate {
  readonly title?: string
  readonly icon?: HelmxIconName
  readonly tooltip?: string
  readonly dirty?: boolean
  /** Live status light tone (`null` explicitly clears any previously reported tone). */
  readonly statusTone?: StatusLightTone | null
  /** Optional localized hover tooltip for the live status light. */
  readonly statusLabel?: string
}

/** Async-capable close guard registered by a hosted `<Screen>` (`false` vetoes closing the tab). */
export type ScreenBeforeTabCloseHandler = () => boolean | Promise<boolean>

export interface ScreenHostState {
  readonly hosted: boolean
  /**
   * DOM node of the host top bar title slot inside `.pane-title-group`. A hosted
   * `<Screen titlePopover>` portals its clickable title trigger here so it replaces
   * the static `.pane-title` span while keeping the React tree inside the plugin.
   */
  readonly headerTitleSlot?: HTMLElement | null
  /** Current resolved topbar title string owned by the host (`ScreenHost`). */
  readonly headerTitle?: string
  /**
   * Invoked by `<Screen>` when it claims or releases the host title slot
   * (cleaned up with `false` on unmount or `<Activity mode="hidden">`).
   */
  readonly onHeaderTitleClaimChange?: (claimed: boolean) => void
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
   * (cleaned up with `false` on unmount or `<Activity mode="hidden">`).
   */
  readonly onSidebarClaimChange?: (claimed: boolean, label?: string) => void
  /**
   * Dismisses the mobile navigation drawer after an item inside the portalled
   * sidebar is selected (items may also set `data-sidebar-nav-close="true"`).
   */
  readonly closeMobileSidebar?: () => void
  /** True when mounted in primary `ScreenWindowStage` for a screen declaring `workspaceTabs`. */
  readonly multiDocHosted?: boolean
  /** True when visible (`false` while hidden inside React `<Activity>`). Defaults to `true`. */
  readonly active?: boolean
  /** Report dynamic tab/topbar title, icon, tooltip, and dirty state. */
  readonly onTabMetaChange?: (meta: ScreenTabMetaUpdate) => void
  /** Register/clear async close guard (persists across `<Activity mode="hidden">`; cleared on frame unmount). */
  readonly setBeforeTabClose?: (handler: ScreenBeforeTabCloseHandler | null) => void
  /** Pin enclosing workspace tab (`preview` -> `pinned`). */
  readonly onPinTab?: () => void
  /** Programmatically close enclosing workspace tab (`force: true` bypasses `beforeClose` guard). */
  readonly onCloseTab?: (options?: { force?: boolean }) => void
}

export interface ScreenSidebarHostedState {
  /** True when the enclosing primary ScreenHost provides a live sidebar portal slot. */
  readonly hosted: boolean
  /** Optional host callback to close the mobile navigation drawer after item selection. */
  readonly closeMobileSidebar?: () => void
}

export interface ScreenTabHostState {
  /** True when mounted in primary `ScreenWindowStage` for a screen declaring `workspaceTabs`. */
  readonly multiDocHosted: boolean
  /** True when visible (`false` while hidden inside React `<Activity>`). Defaults to `true`. */
  readonly active: boolean
  /** Pin enclosing workspace tab (`preview` -> `pinned`). */
  readonly pinTab?: () => void
  /** Programmatically close enclosing workspace tab (`force: true` bypasses `beforeClose` guard). */
  readonly closeTab?: (options?: { force?: boolean }) => void
}

const DEFAULT_SCREEN_HOST_STATE: ScreenHostState = Object.freeze({ hosted: false })

/** Provided by the host ScreenHost only (never part of plugin-facing UI_SHARED_EXPORTS). */
export const ScreenHostContext = createContext<ScreenHostState>(DEFAULT_SCREEN_HOST_STATE)

/** Read the host screen shell state (hosted flag + optional top bar / toolbar / sidebar / tab slots). */
export function useScreenHost(): ScreenHostState {
  return useContext(ScreenHostContext)
}

/**
 * Host-only context injecting trailing mobile topbar controls (such as the browser-style
 * `[N]` `<TabCountButton>`) once around `.helmx-primary-pane` so every primary `ScreenFrame`
 * renders it automatically without prop-drilling or leaking into split panes.
 */
export const ScreenTopbarTrailingContext = createContext<ReactNode>(null)

/** Read the host-injected trailing topbar control (null outside primary pane or on desktop). */
export function useScreenTopbarTrailing(): ReactNode {
  return useContext(ScreenTopbarTrailingContext)
}

/**
 * Reports whether the enclosing `<Screen>` has an active host left-sidebar portal slot
 * (true on visible primary screen mounts; false in hidden `<Activity>`, split-pane, standalone, or SSR).
 * Lets tree-based plugin screens omit their inline fallback sidebar when portalled
 * into the host sidebar.
 */
export function useScreenSidebarHosted(): ScreenSidebarHostedState {
  const { hosted, active, sidebarSlot, closeMobileSidebar } = useScreenHost()
  const sidebarHosted = hosted && active !== false && sidebarSlot != null
  return useMemo<ScreenSidebarHostedState>(
    () =>
      closeMobileSidebar !== undefined
        ? { hosted: sidebarHosted, closeMobileSidebar }
        : { hosted: sidebarHosted },
    [sidebarHosted, closeMobileSidebar],
  )
}

/**
 * Plugin-facing workspace tab host hook: exposes whether the enclosing screen is flattened
 * into primary multi-doc workspace tabs (`multiDocHosted`), whether its kept-alive frame is
 * currently visible (`active`), and tab lifecycle handles (`pinTab` / `closeTab`).
 */
export function useScreenTabHost(): ScreenTabHostState {
  const { hosted, multiDocHosted, active, onPinTab, onCloseTab } = useScreenHost()
  const isMultiDoc = hosted && multiDocHosted === true
  const isActive = active !== false
  return useMemo<ScreenTabHostState>(
    () => ({
      multiDocHosted: isMultiDoc,
      active: isActive,
      ...(onPinTab !== undefined ? { pinTab: onPinTab } : {}),
      ...(onCloseTab !== undefined ? { closeTab: onCloseTab } : {}),
    }),
    [isMultiDoc, isActive, onPinTab, onCloseTab],
  )
}
