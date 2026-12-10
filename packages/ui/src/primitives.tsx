/**
 * Lightweight layout primitives shared by plugins (composable, stateless, SSR safe):
 * - All of them reuse the generic design-system classes from the host styles.css
 *   (.screen-container / .screen-header / .screen-toolbar / .helmx-table-wrap /
 *   .helmx-table / .table-empty / .loading-state / .kv-grid, etc.). No new CSS theme is
 *   introduced and there is no opaque columns/data table — structure and cells
 *   are still expressed as JSX;
 * - No document / window access, renderToString works directly. The only portals
 *   are `Screen actions` / `Screen toolbar` into the host-provided top bar and
 *   toolbar slots (`ScreenHostContext`); without a slot both render inline, so
 *   SSR and unhosted mounts never touch a Portal;
 * - This file only exports components and TS types (same contract as the host
 *   Fast Refresh rule). `ScreenFrame` is the pane skeleton shared with the web
 *   `ScreenHost` (host-only, not part of plugin-facing `UI_SHARED_EXPORTS`).
 */
import { Children, Fragment, isValidElement, useEffect, useId, useRef, useState, type AriaRole, type HTMLAttributes, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useUiTranslator } from './ui-locale-context.js'
import { HelmxIcon, type HelmxIconName } from './icons.js'
import { useScreenHost, useScreenTopbarTrailing, type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate } from './screen-host.js'
import type { StatusLightTone } from './primitives/status-light-model.js'
import { uiCopy } from './ui-copy.js'
import { EmptyState, LoadingState } from './primitives/FeedbackPrimitives.js'
import { Popover, PopoverContent, PopoverTrigger } from './primitives/Popover.js'
import { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect.js'
import { useUiScopeId } from './ui-scope-context.js'
import { usePersistedState } from './ui-state-context.js'
import type { UiStateTier } from './ui-state-model.js'
import { ScreenToolbarContext } from './primitives/primitive-helpers.js'
import { joinClass } from './join-class.js'
import { hasRenderable } from './has-renderable.js'

function parseBooleanState(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function isSameScreenTabMeta(a: ScreenTabMetaUpdate, b: ScreenTabMetaUpdate): boolean {
  return (
    a.title === b.title &&
    a.icon === b.icon &&
    a.tooltip === b.tooltip &&
    a.dirty === b.dirty &&
    a.statusTone === b.statusTone &&
    a.statusLabel === b.statusLabel
  )
}

// ---------------------------------------------------------------------------
// ScreenFrame: shared pane skeleton (46px topbar / toolbar / scroll stage)
// ---------------------------------------------------------------------------

/**
 * Shared full-height pane skeleton behind the topbar page shell:
 *
 * ```text
 * .helmx-pane.screen-pane
 * ├── .pane-topbar        46px: [icon] title subtitle … .pane-actions (actions, topbarEnd)
 * ├── toolbar             verbatim: fixed `.screen-toolbar-bar` or the host toolbar slot
 * ├── .screen-host-body   single scroll stage (children verbatim)
 * └── overlays            verbatim (DetailDrawer / Dialog), outside the scroll body
 * ```
 *
 * Composed by both `<Screen topbar>` (core centers) and the host `ScreenHost`
 * (plugin screens) so the two shells cannot drift apart. Mechanism only: no
 * routing, store, or portal logic — the toolbar, stage content, and the host
 * action slot are passed through verbatim by the caller.
 */
export interface ScreenFrameProps {
  /** Extra class name appended to the `.helmx-pane.screen-pane` root. */
  className?: string
  /** Optional `data-view` attribute stamped on the root element. */
  dataView?: string
  /** Optional leading icon for the 46px topbar (HelmxIcon name string or custom ReactNode). */
  icon?: string | ReactNode
  /** Topbar title text (`.pane-title`). */
  title?: ReactNode
  /** Optional custom title node/slot rendered inside `.pane-title-group` (e.g. clickable title popover trigger or host portal slot). */
  titleSlot?: ReactNode
  /** Hide the default static `.pane-title` span (e.g. when `titleSlot` renders the active title trigger). */
  titleHidden?: boolean
  /** Topbar subtitle text (`.screen-subtitle`), beside the title. */
  subtitle?: ReactNode
  /** Content inside `.pane-actions`, before `topbarEnd` (e.g. a host actions slot). */
  actions?: ReactNode
  /** Trailing content at the far right of `.pane-actions` (split toggle / close-split button). */
  topbarEnd?: ReactNode
  /**
   * Optional explicit trailing slot after `topbarEnd` (e.g. mobile `[N]` tab button).
   * When omitted, automatically reads `useScreenTopbarTrailing()` from `ScreenTopbarTrailingContext`.
   * Pass `null` to explicitly suppress inherited trailing controls (e.g. inside split panes).
   */
  topbarTrailing?: ReactNode
  /** Custom node rendered in place of the standard `.pane-topbar` composition. */
  topbar?: ReactNode
  /** Rendered verbatim between the topbar and the scroll stage (toolbar bar or host toolbar slot). */
  toolbar?: ReactNode
  /** Optional `id` forwarded to the scrollable `.screen-host-body`. */
  bodyId?: string
  /** Optional ARIA `role` forwarded to the scrollable `.screen-host-body`. */
  bodyRole?: AriaRole
  /** Optional overlays (DetailDrawer, Dialog, ConfirmDialog) rendered outside the scroll body. */
  overlays?: ReactNode
  /** Scroll stage content, rendered verbatim inside `.screen-host-body`. */
  children?: ReactNode
}

function renderTopbarIcon(icon: string | ReactNode): ReactNode {
  if (typeof icon === 'string') {
    return <HelmxIcon name={icon} size={14} />
  }
  return icon
}

export function ScreenFrame(props: ScreenFrameProps): ReactNode {
  const {
    className,
    dataView,
    icon,
    title,
    titleSlot,
    titleHidden,
    subtitle,
    actions,
    topbarEnd,
    topbarTrailing,
    topbar,
    toolbar,
    bodyId,
    bodyRole,
    overlays,
    children,
  } = props
  const pluginScopeId = useUiScopeId()
  const hostTopbarTrailing = useScreenTopbarTrailing()
  const resolvedTopbarTrailing = topbarTrailing !== undefined ? topbarTrailing : hostTopbarTrailing
  const hasTitle = hasRenderable(title)
  const hasSubtitle = hasRenderable(subtitle)
  const hasActions = hasRenderable(actions)
  const hasTopbarEnd = hasRenderable(topbarEnd)
  const hasTopbarTrailing = hasRenderable(resolvedTopbarTrailing)

  return (
    <div
      className={joinClass('helmx-pane', 'screen-pane', className)}
      data-view={dataView}
      data-plugin-id={pluginScopeId}
    >
      {hasRenderable(topbar) ? topbar : (
        <div className="pane-topbar">
          <div className="pane-title-group">
            {hasRenderable(icon) && renderTopbarIcon(icon)}
            {!titleHidden && hasTitle && <span className="pane-title">{title}</span>}
            {titleSlot}
            {hasSubtitle && <span className="screen-subtitle">{subtitle}</span>}
          </div>
          {(hasActions || hasTopbarEnd || hasTopbarTrailing) && (
            <div className="pane-actions">
              {actions}
              {topbarEnd}
              {hasTopbarTrailing && resolvedTopbarTrailing}
            </div>
          )}
        </div>
      )}
      {hasRenderable(toolbar) ? toolbar : null}
      <div id={bodyId} role={bodyRole} className="screen-host-body" data-screen-host="true">
        {children}
      </div>
      {hasRenderable(overlays) ? overlays : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Screen: unified full-screen page shell (topbar / sticky toolbar / scroll stage)
// ---------------------------------------------------------------------------

/**
 * Page layout mode contract shared between Screen and the host ScreenHost stage:
 * - 'contained' (default): standard centered max-width reading/management flow;
 * - 'full-bleed': edge-to-edge full-width workspace (wide tables, split views, canvases).
 */
export type ScreenLayout = 'contained' | 'full-bleed'

export interface ScreenProps {
  /** Extra container class name (`.screen-container`, or `.helmx-pane.screen-pane` when `topbar` is enabled). */
  className?: string
  /** Extra class name appended to the inner `.screen-container` when `topbar` is enabled. */
  contentClassName?: string
  /** Page layout mode ('contained' default, or 'full-bleed' for edge-to-edge screens). */
  layout?: ScreenLayout
  /**
   * Optional host-pane topbar mode for core full-screen views (System Centers, Overview)
   * that are not mounted inside `ScreenHost`:
   * - `true`: renders the shared `ScreenFrame` skeleton (`.helmx-pane.screen-pane` + 46px
   *   `.pane-topbar` with `icon`, `title`, `subtitle`, `actions`, `topbarEnd`) + fixed
   *   `.screen-toolbar-bar` + `.screen-host-body`;
   * - custom `ReactNode`: renders that node directly as the topbar inside `.helmx-pane.screen-pane`;
   * - omitted / `false` (default): standard `<Screen>` for `ScreenHost` and standalone/SSR views.
   */
  topbar?: boolean | ReactNode
  /** Optional leading icon for the 46px topbar (HelmxIcon name string or custom ReactNode). */
  icon?: string | ReactNode
  /** Page header content (inline mode): defaults to the title/subtitle/actions composition. */
  header?: ReactNode
  /** Main title text; rendered in `.pane-topbar .pane-title` in `topbar={true}` mode. */
  title?: ReactNode
  /**
   * Optional detail popover content opened by clicking the topbar/header title.
   * Replaces the static title text with a clickable `.pane-title-btn` trigger.
   */
  titlePopover?: ReactNode
  /** Controlled open state for `titlePopover`. */
  titlePopoverOpen?: boolean
  /** Callback invoked when `titlePopover` opens or closes. */
  onTitlePopoverOpenChange?: (open: boolean) => void
  /** Subtitle text (inline header, or beside the title in `topbar={true}` mode). */
  subtitle?: ReactNode
  /**
   * Action area on the right of the header/topbar (buttons etc.). Inside a host
   * ScreenHost it portals into `.pane-topbar .pane-actions` (before split controls);
   * in `topbar={true}` mode it sits inside `.pane-topbar .pane-actions` before `topbarEnd`;
   * otherwise it sits at the right of the inline `.screen-header`.
   * Ignored when a custom `header` is passed in inline mode.
   */
  actions?: ReactNode
  /**
   * Trailing host controls rendered at the far right of `.pane-topbar .pane-actions`
   * (after `actions`) in `topbar={true}` mode (e.g. split toggle / close-split button).
   */
  topbarEnd?: ReactNode
  /**
   * Fixed single-row toolbar rendered directly below the 46px topbar with a hairline
   * bottom border (`.screen-toolbar-bar`). Inside `ScreenHost` with `toolbarSlot`,
   * portals above `.screen-host-body`; in `topbar` mode renders directly between
   * `.pane-topbar` and `.screen-host-body`; otherwise renders sticky inline (SSR-safe).
   */
  toolbar?: ReactNode
  /** Optional diagnostics / notice banner rendered above the main body content. */
  banner?: ReactNode
  /**
   * Optional navigation tree / sidebar content portalled into the host's left
   * `.sidebar-context` when hosted on the primary screen (`!isSplit`).
   * Ignored in split-pane, standalone, or SSR mounts where no `sidebarSlot` exists.
   */
  sidebar?: ReactNode
  /**
   * Optional label shown in the host sidebar header while taken over by `sidebar`
   * (defaults to `title` when `title` is a string).
   */
  sidebarTitle?: string
  /** Dynamic title reported to the enclosing host workspace tab & topbar (hosted mode). */
  tabTitle?: string
  /** Dynamic icon reported to the enclosing host workspace tab & topbar (hosted mode). */
  tabIcon?: HelmxIconName
  /** Dynamic tooltip reported to the enclosing host workspace tab (hosted mode). */
  tabTooltip?: string
  /** Dirty indicator reported to the enclosing host workspace tab (hosted mode). */
  tabDirty?: boolean
  /** Live status light tone reported to the enclosing host workspace tab (`null` clears a previous tone). */
  tabStatusTone?: StatusLightTone | null
  /** Optional localized hover tooltip for the enclosing host workspace tab status light. */
  tabStatusLabel?: string
  /**
   * Optional async close guard registered on the enclosing host workspace tab.
   * Return `false` (or a Promise resolving to `false`) to veto closing the tab (e.g. while
   * confirming unsaved edits). Persists across React `<Activity mode="hidden">` transitions
   * and is cleaned up when the enclosing tab frame actually unmounts.
   */
  onBeforeTabClose?: ScreenBeforeTabCloseHandler
  /** Optional overlays (DetailDrawer, Dialog, ConfirmDialog) rendered outside the scroll body. */
  overlays?: ReactNode
  /** Optional `data-view` attribute stamped on the outer root element. */
  dataView?: string
  /** Optional `id` forwarded to the scrollable `.screen-host-body` in `topbar` mode. */
  bodyId?: string
  /** Optional ARIA `role` forwarded to the scrollable `.screen-host-body` in `topbar` mode. */
  bodyRole?: AriaRole
  children?: ReactNode
}

interface ScreenTitlePopoverTriggerProps {
  label: ReactNode
  content: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

function ScreenTitlePopoverTrigger({
  label,
  content,
  open,
  onOpenChange,
}: ScreenTitlePopoverTriggerProps): ReactNode {
  const tooltip = typeof label === 'string' && label.trim() !== '' ? label : undefined
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="pane-title pane-title-btn"
          title={tooltip}
          data-testid="screen-title-popover-trigger"
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        portalled
        className="pane-title-popover"
        onCloseAutoFocus={(event) => {
          const active = document.activeElement
          if (active !== null && active !== document.body && active !== document.documentElement) {
            event.preventDefault()
          }
        }}
      >
        {content}
      </PopoverContent>
    </Popover>
  )
}

/**
 * Full-screen page shell: unified vertical rhythm, layout width, topbar, sticky
 * hairline toolbar, and scroll stage shared by core centers and plugin screens.
 *
 * When mounted inside the host ScreenHost (`ScreenHostContext.hosted === true`)
 * without a custom `header`, omits the duplicate `.screen-title` structurally,
 * portals `actions` into `headerActionsSlot` and `toolbar` into `toolbarSlot`
 * when provided, and collapses `.screen-header` when nothing remains.
 * When `topbar` is enabled (core centers / overview), composes the shared
 * `ScreenFrame` (identical to the host ScreenHost skeleton) around the
 * `.screen-container` stage without importing any web store or routing code.
 */
export function Screen(props: ScreenProps): ReactNode {
  const {
    className,
    contentClassName,
    layout = 'contained',
    topbar,
    icon,
    header,
    title,
    titlePopover,
    titlePopoverOpen,
    onTitlePopoverOpenChange,
    subtitle,
    actions,
    topbarEnd,
    toolbar,
    banner,
    sidebar,
    sidebarTitle,
    tabTitle,
    tabIcon,
    tabTooltip,
    tabDirty,
    tabStatusTone,
    tabStatusLabel,
    onBeforeTabClose,
    overlays,
    dataView,
    bodyId,
    bodyRole,
    children,
  } = props
  const pluginScopeId = useUiScopeId()
  const {
    hosted,
    active,
    headerTitleSlot,
    headerTitle,
    onHeaderTitleClaimChange,
    headerActionsSlot,
    toolbarSlot,
    sidebarSlot,
    sidebarPluginId,
    onSidebarClaimChange,
    onTabMetaChange,
    setBeforeTabClose,
  } = useScreenHost()
  const hasToolbar = hasRenderable(toolbar)
  const hasBanner = hasRenderable(banner)
  const hasSidebar = hasRenderable(sidebar)
  const hasOverlays = hasRenderable(overlays)
  const hasTitlePopover = hasRenderable(titlePopover)
  const topbarMode = topbar !== undefined && topbar !== false
  const isHostActive = active !== false
  const titlePopoverInHostSlot =
    !topbarMode && hosted && isHostActive && headerTitleSlot != null && hasTitlePopover
  const sidebarInHostSlot = !topbarMode && hosted && isHostActive && sidebarSlot != null && hasSidebar
  const resolvedSidebarLabel =
    sidebarTitle ?? (typeof title === 'string' ? title : undefined)

  useIsomorphicLayoutEffect(() => {
    if (topbarMode || !hosted || onHeaderTitleClaimChange === undefined) return
    onHeaderTitleClaimChange(titlePopoverInHostSlot)
    return () => {
      onHeaderTitleClaimChange(false)
    }
  }, [topbarMode, hosted, onHeaderTitleClaimChange, titlePopoverInHostSlot])

  useEffect(() => {
    if (topbarMode || !hosted || onSidebarClaimChange === undefined) return
    if (!isHostActive) {
      onSidebarClaimChange(false)
      return
    }
    onSidebarClaimChange(hasSidebar, hasSidebar ? resolvedSidebarLabel : undefined)
    return () => {
      onSidebarClaimChange(false)
    }
  }, [topbarMode, hosted, isHostActive, onSidebarClaimChange, hasSidebar, resolvedSidebarLabel])

  const hasPushedTabMetaRef = useRef(false)
  const lastPushedTabMetaRef = useRef<ScreenTabMetaUpdate | null>(null)
  const lastPushedTabMetaSinkRef = useRef<((meta: ScreenTabMetaUpdate) => void) | undefined>(undefined)
  const onTabMetaChangeRef = useRef(onTabMetaChange)
  onTabMetaChangeRef.current = onTabMetaChange
  const pendingHiddenTabMetaRef = useRef<ScreenTabMetaUpdate | null>(null)
  const hiddenTabMetaFlushScheduledRef = useRef(false)

  const hasAnyTabMeta =
    tabTitle !== undefined ||
    tabIcon !== undefined ||
    tabTooltip !== undefined ||
    tabDirty !== undefined ||
    tabStatusTone !== undefined ||
    tabStatusLabel !== undefined
  const nextTabMeta: ScreenTabMetaUpdate = {
    title: tabTitle,
    icon: tabIcon,
    tooltip: tabTooltip,
    dirty: tabDirty,
    ...(tabStatusTone !== undefined ? { statusTone: tabStatusTone } : {}),
    ...(tabStatusLabel !== undefined ? { statusLabel: tabStatusLabel } : {}),
  }

  // While hidden inside React 19 `<Activity mode="hidden">`, `useEffect` does not run
  // even when offscreen re-renders occur (e.g. a background terminal transitioning
  // working -> done -> idle). Coalesce genuine metadata diffs into a post-render microtask
  // so the host tab strip reflects background status changes immediately without triggering
  // cross-component setState during render.
  if (
    !topbarMode &&
    hosted &&
    !isHostActive &&
    onTabMetaChange !== undefined &&
    typeof document !== 'undefined' &&
    typeof queueMicrotask === 'function' &&
    (hasAnyTabMeta || hasPushedTabMetaRef.current) &&
    (lastPushedTabMetaRef.current === null || !isSameScreenTabMeta(lastPushedTabMetaRef.current, nextTabMeta))
  ) {
    pendingHiddenTabMetaRef.current = nextTabMeta
    if (!hiddenTabMetaFlushScheduledRef.current) {
      hiddenTabMetaFlushScheduledRef.current = true
      queueMicrotask(() => {
        hiddenTabMetaFlushScheduledRef.current = false
        const pending = pendingHiddenTabMetaRef.current
        pendingHiddenTabMetaRef.current = null
        const sink = onTabMetaChangeRef.current
        if (pending === null || sink === undefined) return
        if (
          lastPushedTabMetaRef.current !== null &&
          isSameScreenTabMeta(lastPushedTabMetaRef.current, pending)
        ) {
          return
        }
        hasPushedTabMetaRef.current = true
        lastPushedTabMetaRef.current = pending
        lastPushedTabMetaSinkRef.current = sink
        sink(pending)
      })
    }
  }

  useEffect(() => {
    if (topbarMode || !hosted || onTabMetaChange === undefined) return
    pendingHiddenTabMetaRef.current = null
    if (!hasAnyTabMeta && !hasPushedTabMetaRef.current) return
    if (
      lastPushedTabMetaRef.current !== null &&
      lastPushedTabMetaSinkRef.current === onTabMetaChange &&
      isSameScreenTabMeta(lastPushedTabMetaRef.current, nextTabMeta)
    ) {
      return
    }
    hasPushedTabMetaRef.current = true
    lastPushedTabMetaRef.current = nextTabMeta
    lastPushedTabMetaSinkRef.current = onTabMetaChange
    onTabMetaChange(nextTabMeta)
    // CRITICAL: Do NOT clear tab metadata in cleanup — React `<Activity mode="hidden">`
    // runs effect cleanups while the kept-alive tab is still open and potentially dirty.
    // The host ScreenWindowFrame (outside `<Activity>`) clears metadata on real unmount.
  }, [
    topbarMode,
    hosted,
    onTabMetaChange,
    tabTitle,
    tabIcon,
    tabTooltip,
    tabDirty,
    tabStatusTone,
    tabStatusLabel,
  ])

  const beforeTabCloseRef = useRef<ScreenBeforeTabCloseHandler | undefined>(onBeforeTabClose)
  beforeTabCloseRef.current = onBeforeTabClose
  const hasRegisteredBeforeCloseRef = useRef(false)
  const hasBeforeTabClose = onBeforeTabClose !== undefined

  useEffect(() => {
    if (topbarMode || !hosted || setBeforeTabClose === undefined) return
    if (hasBeforeTabClose) {
      hasRegisteredBeforeCloseRef.current = true
      setBeforeTabClose(() => {
        const handler = beforeTabCloseRef.current
        return handler !== undefined ? handler() : true
      })
    } else if (hasRegisteredBeforeCloseRef.current) {
      hasRegisteredBeforeCloseRef.current = false
      setBeforeTabClose(null)
    }
    // CRITICAL: Do NOT unregister in cleanup — React `<Activity mode="hidden">`
    // runs effect cleanups while the tab stays open and must remain guarded!
    // The host ScreenWindowFrame (outside `<Activity>`) unregisters on real unmount.
  }, [topbarMode, hosted, setBeforeTabClose, hasBeforeTabClose])
  // Hosted with a toolbar slot: the bar portals above the host `.screen-host-body`;
  // without a slot (standalone / SSR) it falls back to the sticky inline bar.
  const toolbarInHostSlot = hosted && toolbarSlot != null && hasToolbar
  const toolbarBar = hasToolbar ? (
    <div
      className={joinClass('screen-toolbar-bar', !topbarMode && !toolbarInHostSlot ? 'screen-toolbar-bar-inline' : undefined)}
      data-screen-layout={layout}
      data-plugin-id={pluginScopeId}
    >
      {toolbar}
    </div>
  ) : null

  if (topbarMode) {
    const useTopbarTitlePopover = topbar === true && hasTitlePopover && hasRenderable(title)
    return (
      <ScreenFrame
        className={className}
        dataView={dataView}
        topbar={topbar !== true ? topbar : undefined}
        icon={icon}
        title={title}
        titleHidden={useTopbarTitlePopover}
        titleSlot={
          useTopbarTitlePopover ? (
            <ScreenTitlePopoverTrigger
              label={title}
              content={titlePopover}
              open={titlePopoverOpen}
              onOpenChange={onTitlePopoverOpenChange}
            />
          ) : undefined
        }
        subtitle={subtitle}
        actions={actions}
        topbarEnd={topbarEnd}
        toolbar={toolbarBar}
        bodyId={bodyId}
        bodyRole={bodyRole}
        overlays={overlays}
      >
        <div
          className={joinClass('screen-container', contentClassName)}
          data-screen-layout={layout}
          data-plugin-id={pluginScopeId}
        >
          {hasBanner && <div className="screen-banner">{banner}</div>}
          {children}
        </div>
      </ScreenFrame>
    )
  }

  const hasCustomHeader = hasRenderable(header)
  const showTitle = !hosted && hasRenderable(title)
  const showSubtitle = hasRenderable(subtitle)
  const showActions = !hasCustomHeader && hasRenderable(actions)
  // Hosted with a top bar slot: the action cluster is portalled into the host
  // `.pane-topbar .pane-actions` (React tree stays here, so plugin context and
  // `data-plugin-id` scoped CSS keep working); the inline header row then only
  // remains for a subtitle.
  const actionsInHostTopbar = hosted && headerActionsSlot != null && showActions
  const hasHeader = hasCustomHeader || showTitle || showSubtitle || (showActions && !actionsInHostTopbar)
  const actionsCluster = showActions ? (
    <div className="stack-row" data-plugin-id={pluginScopeId}>
      {actions}
    </div>
  ) : null

  const hostedTitleLabel =
    headerTitle ?? (typeof tabTitle === 'string' && tabTitle.trim() !== '' ? tabTitle : title)

  return (
    <div
      className={joinClass('screen-container', className)}
      data-screen-layout={layout}
      data-view={dataView}
      data-plugin-id={pluginScopeId}
    >
      {hasHeader &&
        (hasCustomHeader ? (
          header
        ) : (
          <div className="screen-header">
            <div className="screen-heading">
              {showTitle &&
                (hasTitlePopover ? (
                  <ScreenTitlePopoverTrigger
                    label={title}
                    content={titlePopover}
                    open={titlePopoverOpen}
                    onOpenChange={onTitlePopoverOpenChange}
                  />
                ) : (
                  <div className="screen-title">{title}</div>
                ))}
              {showSubtitle && <span className="screen-subtitle">{subtitle}</span>}
            </div>
            {!actionsInHostTopbar && actionsCluster}
          </div>
        ))}
      {titlePopoverInHostSlot && headerTitleSlot
        ? createPortal(
            <ScreenTitlePopoverTrigger
              label={hostedTitleLabel}
              content={titlePopover}
              open={titlePopoverOpen}
              onOpenChange={onTitlePopoverOpenChange}
            />,
            headerTitleSlot,
          )
        : null}
      {actionsInHostTopbar && headerActionsSlot ? createPortal(actionsCluster, headerActionsSlot) : null}
      {toolbarInHostSlot && toolbarSlot ? createPortal(toolbarBar, toolbarSlot) : toolbarBar}
      {sidebarInHostSlot && sidebarSlot
        ? createPortal(
            <div
              className="helmx-screen-sidebar-portal"
              data-plugin-id={sidebarPluginId ?? pluginScopeId}
            >
              {sidebar}
            </div>,
            sidebarSlot,
          )
        : null}
      {hasBanner && <div className="screen-banner">{banner}</div>}
      {children}
      {hasOverlays ? overlays : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ScreenSection: page section
// ---------------------------------------------------------------------------

export interface ScreenSectionProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** Section title text (plain strings recommended; compose with titleExtra for complex titles). */
  title?: ReactNode
  /** Extra content on the right of the title row (e.g. count badge, entry button). */
  titleExtra?: ReactNode
  /** Optional leading icon/status indicator placed before the title. */
  leading?: ReactNode
  /** Optional numeric/string count pill displayed beside the title. */
  count?: ReactNode
  /** Enable interactive expand/collapse toggle header. */
  collapsible?: boolean
  /** Controlled expanded state when `collapsible` is true. */
  open?: boolean
  /** Initial uncontrolled expanded state when `collapsible` is true (default true). */
  defaultOpen?: boolean
  /** Callback invoked when expanded state toggles in collapsible mode. */
  onOpenChange?: (open: boolean) => void
  /** Optional persistence key backed by `usePersistedState` when `collapsible` and uncontrolled. */
  persistKey?: string
  /** Persistence tier for `persistKey` (defaults to `'local'`). */
  persistTier?: UiStateTier
  /** Render a trailing hairline horizontal rule after the header. */
  rule?: boolean
  /** Explicit DOM id on the heading/toggle element (`aria-labelledby` target). */
  headingId?: string
  /** Extra class appended to the title text wrapper. */
  titleClassName?: string
  /** Extra class appended to the collapsible toggle button. */
  toggleClassName?: string
  children?: ReactNode
}

/** Page section: optional title/collapsible header + vertically stacked content. */
export function ScreenSection(props: ScreenSectionProps): ReactNode {
  const {
    title,
    titleExtra,
    leading,
    count,
    collapsible = false,
    open,
    defaultOpen = true,
    onOpenChange,
    persistKey,
    persistTier,
    rule = false,
    headingId,
    className,
    titleClassName,
    toggleClassName,
    children,
    ...rest
  } = props

  const generatedId = useId()
  const resolvedHeadingId = headingId ?? generatedId
  const isControlled = open !== undefined
  const shouldPersist = collapsible && !isControlled && persistKey !== undefined && persistKey.length > 0
  const [localOpen, setLocalOpen] = useState<boolean>(defaultOpen)
  const [persistedOpen, setPersistedOpen] = usePersistedState<boolean>(
    shouldPersist ? persistKey : '',
    defaultOpen,
    {
      tier: persistTier ?? 'local',
      enabled: shouldPersist,
      parse: parseBooleanState,
    },
  )
  const isOpen = isControlled ? open : (shouldPersist ? persistedOpen : localOpen)

  if (collapsible) {
    const handleToggle = () => {
      const next = !isOpen
      if (!isControlled) {
        if (shouldPersist) setPersistedOpen(next)
        else setLocalOpen(next)
      }
      onOpenChange?.(next)
    }
    return (
      <section
        className={joinClass('screen-section', className)}
        aria-labelledby={resolvedHeadingId}
        data-collapsible="true"
        data-open={isOpen ? 'true' : 'false'}
        {...rest}
      >
        <div className="screen-section-head">
          <button
            type="button"
            id={resolvedHeadingId}
            className={joinClass('screen-section-toggle', toggleClassName)}
            aria-expanded={isOpen}
            onClick={handleToggle}
          >
            <HelmxIcon
              name={isOpen ? 'chevron-down' : 'chevron-right'}
              size={13}
              className="screen-section-chevron"
            />
            {leading}
            {hasRenderable(title) && (
              <span className={joinClass('screen-section-title-text', titleClassName)}>{title}</span>
            )}
            {hasRenderable(count) && <span className="screen-section-count tabular-nums">{count}</span>}
          </button>
          {hasRenderable(titleExtra) && <span className="screen-subtitle">{titleExtra}</span>}
          {rule && <span className="screen-section-rule" aria-hidden="true" />}
        </div>
        {isOpen && children}
      </section>
    )
  }

  const showStaticHeader = hasRenderable(leading) || hasRenderable(title) || hasRenderable(count) || hasRenderable(titleExtra) || rule
  return (
    <section
      className={joinClass('screen-section', className)}
      aria-labelledby={showStaticHeader && headingId !== undefined ? headingId : undefined}
      {...rest}
    >
      {showStaticHeader && (
        <div className="screen-section-title" id={headingId}>
          {leading}
          {hasRenderable(title) && (
            <span className={joinClass('screen-section-title-text', titleClassName)}>{title}</span>
          )}
          {hasRenderable(count) && <span className="screen-section-count tabular-nums">{count}</span>}
          {hasRenderable(titleExtra) && <span className="screen-subtitle">{titleExtra}</span>}
          {rule && <span className="screen-section-rule" aria-hidden="true" />}
        </div>
      )}
      {children}
    </section>
  )
}

// ---------------------------------------------------------------------------
// ScreenToolbar: header-to-content toolbar row
// ---------------------------------------------------------------------------

export interface ScreenToolbarProps {
  /** Main area (search box, filter selects, category pills…); children compose freely. */
  children?: ReactNode
  /** Right-aligned action cluster (buttons etc.); omitted renders nothing. */
  actions?: ReactNode
  /** Toolbar semantic description (accessibility: aria-label). */
  label?: string
  /** Extra class name (extension point for custom layouts). */
  className?: string
}

/**
 * Standard toolbar row between the page header and content: one flex-wrap row
 * (.screen-toolbar) with the main area on the left and the optional actions
 * cluster pushed right (.screen-toolbar-actions). Reuses the host public CSS
 * vocabulary — plugins stop re-rolling per-plugin toolbar flex rules.
 */
export function ScreenToolbar(props: ScreenToolbarProps): ReactNode {
  const { children, actions, label, className } = props
  return (
    <div role="toolbar" className={joinClass('screen-toolbar', className)} aria-label={label}>
      <ScreenToolbarContext.Provider value={true}>
        {children}
        {actions !== undefined && <div className="screen-toolbar-actions">{actions}</div>}
      </ScreenToolbarContext.Provider>
    </div>
  )
}

// ---------------------------------------------------------------------------
// DataTable: host table primitive + unified loading / empty states
// ---------------------------------------------------------------------------

export interface DataTableProps {
  /** Column count: colSpan for the loading / empty placeholder row (defaults to inference from thead, or 1). */
  columns?: number
  /** Data is loading: renders the unified loading row (children not rendered). */
  loading?: boolean
  /** Loading label text. */
  loadingLabel?: string
  /** Data is empty: renders the unified empty row (children not rendered). */
  empty?: boolean
  /** Empty-state label text (defaults to "No data"). */
  emptyLabel?: string
  /** Table semantic description (accessibility: aria-label). */
  label?: string
  className?: string
  /**
   * Table content: thead (custom header) and tbody (data rows) are composed by
   * the caller as JSX. This primitive does not take over column definitions —
   * stay composable, no opaque columns/data table.
   */
  children: ReactNode
}

/** Flattens JSX Fragments, keeping valid React elements. */
function flattenElements(node: ReactNode): ReactElement[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement(child)) return []
    if (child.type === Fragment) {
      const props = child.props as { children?: ReactNode }
      return flattenElements(props.children)
    }
    return [child]
  })
}

/** Computes the placeholder-row colSpan: explicit declaration wins, otherwise sum the colSpans of the first thead row cells. */
function inferColSpan(columns: number | undefined, children: ReactNode): number {
  if (columns !== undefined && Number.isInteger(columns) && columns > 0) return columns
  const thead = flattenElements(children).find((child) => child.type === 'thead')
  const row = thead === undefined
    ? undefined
    : flattenElements((thead.props as { children?: ReactNode }).children).find((child) => child.type === 'tr')
  if (row === undefined) return 1

  const cells = flattenElements((row.props as { children?: ReactNode }).children)
  const span = cells.reduce((total, cell) => {
    const cellProps = cell.props as { colSpan?: unknown }
    const colSpan = typeof cellProps.colSpan === 'number' && Number.isInteger(cellProps.colSpan) && cellProps.colSpan > 0
      ? cellProps.colSpan
      : 1
    return total + colSpan
  }, 0)
  return span || 1
}

/**
 * Composable table: the shell reuses the host .helmx-table-wrap / .helmx-table
 * primitives and unifies the loading / empty placeholder rows; the header and
 * data cells are fully expressed by children JSX:
 *
 * ```tsx
 * <DataTable loading={rows === undefined} empty={rows?.length === 0} columns={4}>
 *   <thead>
 *     <tr><th>ID</th><th>Name</th><th>Status</th><th>Actions</th></tr>
 *   </thead>
 *   <tbody>
 *     {rows?.map((r) => <tr key={r.id}><td>{r.id}</td>…</tr>)}
 *   </tbody>
 * </DataTable>
 * ```
 *
 * Default labels follow the shared UI locale; explicit loadingLabel and
 * emptyLabel props take precedence.
 */
export function DataTable(props: DataTableProps): ReactNode {
  const t = useUiTranslator()
  const {
    columns,
    loading = false,
    loadingLabel = t(uiCopy.loading),
    empty = false,
    emptyLabel = t(uiCopy.noData),
    label,
    className,
    children,
  } = props
  const colSpan = inferColSpan(columns, children)
  return (
    <div className="helmx-table-wrap" role="region" tabIndex={0} aria-label={label}>
      <table className={joinClass('helmx-table', className)} aria-label={label}>
        {loading ? (
          <tbody>
            <tr>
              <td colSpan={colSpan}>
                <LoadingState label={loadingLabel} />
              </td>
            </tr>
          </tbody>
        ) : empty ? (
          <tbody>
            <tr>
              <td colSpan={colSpan} className="table-empty">
                <EmptyState compact title={emptyLabel} />
              </td>
            </tr>
          </tbody>
        ) : (
          children
        )}
      </table>
    </div>
  )
}

// ---------------------------------------------------------------------------
// KvGrid: key-value overview
// ---------------------------------------------------------------------------

export interface KvGridProps {
  /** Key-value pairs rendered in declaration order (key is the label, value is the content). */
  items: ReadonlyArray<{ key: ReactNode; value: ReactNode }>
  className?: string
}

/** Key-value overview grid: reuses the host .kv-grid two-column adaptive primitive (key/value are direct grid children). */
export function KvGrid(props: KvGridProps): ReactNode {
  const { items, className } = props
  return (
    <div className={joinClass('kv-grid', className)}>
      {items.map((item, index) => (
        <Fragment key={index}>
          <div className="kv-key">{item.key}</div>
          <div className="kv-val">{item.value}</div>
        </Fragment>
      ))}
    </div>
  )
}
