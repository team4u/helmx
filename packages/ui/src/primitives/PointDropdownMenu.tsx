/**
 * On-demand coordinate-anchored `<PointDropdownMenu>` primitive (`@helmx/ui`).
 *
 * Solves Radix `@radix-ui/react-dropdown-menu`'s lack of a standalone `Anchor`
 * without replacing or remounting existing visible `...` menu triggers:
 * - Renders zero extra DOM when `point === null`;
 * - When `point !== null`, mounts a `modal={true}` `<DropdownMenu open>` anchored to
 *   a 1×1 viewport-fixed virtual trigger (`--helmx-context-x` / `--helmx-context-y` in
 *   `Overlays.css`, portalled to `document.body` so ancestor transforms never skew coordinates);
 * - `modal={true}` natively locks background scrolling (preventing anchor drift) and
 *   dismisses immediately on outside left-click or right-click;
 * - `onCloseAutoFocus` prevents Radix from focusing the invisible anchor or `document.body`,
 *   restoring focus precisely to the originating trigger element (or a surviving sibling via
 *   `findFallbackFocusTarget` if the item unmounted) while yielding automatically when a
 *   menu item opens a follow-up `<Dialog>` / `<ConfirmDialog>`.
 *
 * This file only exports React components and TS types (Fast Refresh contract).
 */
import * as React from 'react'
import { createPortal } from 'react-dom'
import { joinClass } from '../join-class.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  type DropdownMenuContentProps,
} from './DropdownMenu.js'
import type { ContextMenuPoint } from './context-menu-model.js'
import {
  findFallbackFocusTarget,
  getOpenOverlayCount,
  isElementVisiblyFocusable,
} from './primitive-helpers.js'

export interface PointDropdownMenuProps
  extends Omit<DropdownMenuContentProps, 'children' | 'portalled'> {
  /** Viewport `(x, y)` coordinates; `null` unmounts the menu completely (zero extra DOM). */
  point: ContextMenuPoint | null
  /** Called when the menu closes (Escape, outside click/right-click, item select, or navigation). */
  onClose: () => void
  /** Menu items (`DropdownMenuItem`, `DropdownMenuSeparator`, `DropdownMenuLabel`, etc.). */
  children?: React.ReactNode
  /** Explicit ref to restore focus to on close (takes precedence over `returnFocusTarget`). */
  returnFocusRef?: React.RefObject<HTMLElement | null>
  /** Explicit element (or getter) to restore focus to on close. */
  returnFocusTarget?: HTMLElement | null | (() => HTMLElement | null)
  /** Owning container element for fallback focus restoration if the triggering item unmounted. */
  returnFocusContainer?: HTMLElement | null
  /** Whether Radix `DropdownMenu` runs in modal mode (locks background scroll & dismisses on outside click/right-click). Defaults to `true`. */
  modal?: boolean
  /** Portal both the coordinate anchor and menu content into `document.body` (or `container`). Defaults to `true`. */
  portalled?: boolean
  /** Optional portal container element. */
  container?: HTMLElement | null
  /** Render inline without portals (SSR or isolated DOM tests). Defaults to `false`. */
  inline?: boolean
}

function collectAncestors(element: HTMLElement | null): HTMLElement[] {
  if (element === null || typeof document === 'undefined') return []
  const ancestors: HTMLElement[] = []
  let cur = element.parentElement
  while (cur !== null && cur !== document.body && cur !== document.documentElement) {
    ancestors.push(cur)
    cur = cur.parentElement
  }
  return ancestors
}

function resolveTarget(
  returnFocusRef?: React.RefObject<HTMLElement | null>,
  returnFocusTarget?: HTMLElement | null | (() => HTMLElement | null),
): HTMLElement | null {
  if (returnFocusRef?.current != null) return returnFocusRef.current
  if (typeof returnFocusTarget === 'function') return returnFocusTarget()
  return returnFocusTarget ?? null
}

function mergeRefs<T>(
  a: React.ForwardedRef<T>,
  b: React.MutableRefObject<T | null>,
): React.RefCallback<T> {
  return (node) => {
    b.current = node
    if (typeof a === 'function') {
      a(node)
    } else if (a !== null) {
      a.current = node
    }
  }
}

interface MountedPointDropdownMenuProps extends Omit<PointDropdownMenuProps, 'point'> {
  point: ContextMenuPoint
  forwardedRef: React.ForwardedRef<React.ComponentRef<typeof DropdownMenuContent>>
}

function MountedPointDropdownMenu({
  point,
  onClose,
  children,
  returnFocusRef,
  returnFocusTarget,
  returnFocusContainer,
  modal = true,
  portalled = true,
  container,
  inline = false,
  side = 'bottom',
  align = 'start',
  sideOffset = 2,
  alignOffset = 0,
  collisionPadding = 8,
  className = '',
  onCloseAutoFocus,
  onContextMenu,
  forwardedRef,
  ...contentProps
}: MountedPointDropdownMenuProps) {
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const openOverlayCountAtMountRef = React.useRef<number>(getOpenOverlayCount())

  // Snapshot focus targets & surviving ancestor chain so Radix's deferred `setTimeout(0)`
  // unmount auto-focus handler still has valid references after `point` resets to `null`.
  const initialTarget = resolveTarget(returnFocusRef, returnFocusTarget)
  const focusSnapshotRef = React.useRef<{
    target: HTMLElement | null
    container: HTMLElement | null
    ancestors: HTMLElement[]
  }>({
    target: initialTarget,
    container: returnFocusContainer ?? null,
    ancestors: collectAncestors(returnFocusContainer ?? initialTarget),
  })

  React.useEffect(() => {
    const resolved = resolveTarget(returnFocusRef, returnFocusTarget)
    const owner = returnFocusContainer ?? focusSnapshotRef.current.container
    focusSnapshotRef.current = {
      target: resolved ?? focusSnapshotRef.current.target,
      container: owner,
      ancestors: collectAncestors(owner ?? resolved ?? focusSnapshotRef.current.target),
    }
  }, [returnFocusRef, returnFocusTarget, returnFocusContainer])

  // Dismiss floating coordinate menu on browser history / hash navigation.
  React.useEffect(() => {
    if (typeof window === 'undefined') return
    const handleNavigate = (): void => {
      onClose()
    }
    window.addEventListener('popstate', handleNavigate)
    window.addEventListener('hashchange', handleNavigate)
    return () => {
      window.removeEventListener('popstate', handleNavigate)
      window.removeEventListener('hashchange', handleNavigate)
    }
  }, [onClose])

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) onClose()
    },
    [onClose],
  )

  const handleCloseAutoFocus = React.useCallback(
    (event: Event) => {
      onCloseAutoFocus?.(event)
      if (event.defaultPrevented) return

      // Always suppress Radix's default focus return to the invisible virtual anchor.
      event.preventDefault()

      if (typeof document === 'undefined') return

      // Yield when a menu action opened a follow-up Dialog / AlertDialog / ConfirmDialog
      // or when another menu/dialog already owns focus.
      if (getOpenOverlayCount() > openOverlayCountAtMountRef.current) {
        return
      }
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        (contentRef.current === null || !contentRef.current.contains(active)) &&
        active.closest('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null
      ) {
        return
      }

      const snapshot = focusSnapshotRef.current
      const preferred = resolveTarget(returnFocusRef, returnFocusTarget) ?? snapshot.target
      if (preferred !== null && isElementVisiblyFocusable(preferred, contentRef.current)) {
        preferred.focus({ preventScroll: true })
        return
      }

      const fallback = findFallbackFocusTarget({
        container: snapshot.container,
        ancestors: snapshot.ancestors,
        excludeRoot: contentRef.current,
      })
      if (fallback !== null) {
        fallback.focus({ preventScroll: true })
      }
    },
    [onCloseAutoFocus, returnFocusRef, returnFocusTarget],
  )

  const handleContentContextMenu = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      onContextMenu?.(event)
      if (!event.defaultPrevented && !event.shiftKey) {
        event.preventDefault()
      }
    },
    [onContextMenu],
  )

  const anchorStyle = React.useMemo(
    () =>
      ({
        '--helmx-context-x': `${point.x}px`,
        '--helmx-context-y': `${point.y}px`,
      }) as React.CSSProperties,
    [point.x, point.y],
  )

  const anchorNode = (
    <DropdownMenuTrigger asChild>
      <span
        aria-hidden="true"
        tabIndex={-1}
        className="helmx-context-menu-anchor"
        style={anchorStyle}
      />
    </DropdownMenuTrigger>
  )

  const portalHost =
    portalled && !inline && typeof window !== 'undefined' && typeof document !== 'undefined'
      ? (container ?? document.body)
      : null

  const contentNode = (
    <DropdownMenuContent
      ref={mergeRefs(forwardedRef, contentRef)}
      portalled={false}
      side={side}
      align={align}
      sideOffset={sideOffset}
      alignOffset={alignOffset}
      collisionPadding={collisionPadding}
      className={joinClass('helmx-context-menu-content', className)}
      onCloseAutoFocus={handleCloseAutoFocus}
      onContextMenu={handleContentContextMenu}
      {...contentProps}
    >
      {children}
    </DropdownMenuContent>
  )

  return (
    <DropdownMenu open modal={modal} onOpenChange={handleOpenChange}>
      {portalHost !== null ? createPortal(anchorNode, portalHost) : anchorNode}
      {portalled ? (
        <DropdownMenuPortal container={container} inline={inline}>
          {contentNode}
        </DropdownMenuPortal>
      ) : (
        contentNode
      )}
    </DropdownMenu>
  )
}

/**
 * Controlled coordinate-anchored dropdown menu for right-click & keyboard `ContextMenu`/`Shift+F10`.
 * Renders zero DOM when `point === null`.
 */
export const PointDropdownMenu = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuContent>,
  PointDropdownMenuProps
>(({ point, ...props }, ref) => {
  if (point === null) return null
  return (
    <MountedPointDropdownMenu
      key={`${point.x},${point.y}`}
      point={point}
      forwardedRef={ref}
      {...props}
    />
  )
})
PointDropdownMenu.displayName = 'PointDropdownMenu'
