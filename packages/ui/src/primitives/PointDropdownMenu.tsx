import * as React from 'react'
import { createPortal } from 'react-dom'
import { assignRef } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuPortal, DropdownMenuTrigger, type DropdownMenuContentProps } from './DropdownMenu.js'
import { useFloatingPortalContainer } from './floating-portal-container.js'
import type { ContextMenuPoint } from './context-menu-model.js'
import { findFallbackFocusTarget, getOpenOverlayCount, isElementVisiblyFocusable } from './primitive-helpers.js'

export interface PointDropdownMenuProps extends Omit<DropdownMenuContentProps, 'children' | 'portalled'> {
  point: ContextMenuPoint | null
  onClose: () => void
  children?: React.ReactNode
  returnFocusRef?: React.RefObject<HTMLElement | null>
  returnFocusTarget?: HTMLElement | null | (() => HTMLElement | null)
  returnFocusContainer?: HTMLElement | null
  modal?: boolean
  portalled?: boolean
  container?: HTMLElement | null
  inline?: boolean
}

function collectAncestors(el: HTMLElement | null): HTMLElement[] {
  if (el === null || typeof document === 'undefined') return []
  const out: HTMLElement[] = []
  for (let cur = el.parentElement; cur !== null && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) out.push(cur)
  return out
}

function resolveTarget(
  ref?: React.RefObject<HTMLElement | null>,
  target?: HTMLElement | null | (() => HTMLElement | null),
): HTMLElement | null {
  return ref?.current ?? (typeof target === 'function' ? target() : (target ?? null))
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
}: Omit<PointDropdownMenuProps, 'point'> & {
  point: ContextMenuPoint
  forwardedRef: React.ForwardedRef<React.ComponentRef<typeof DropdownMenuContent>>
}) {
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const portalContainer = useFloatingPortalContainer(container)
  const openOverlayCountAtMountRef = React.useRef(getOpenOverlayCount())
  const initialTarget = resolveTarget(returnFocusRef, returnFocusTarget)
  const focusSnapshotRef = React.useRef({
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

  React.useEffect(() => {
    if (typeof window === 'undefined') return
    window.addEventListener('popstate', onClose)
    window.addEventListener('hashchange', onClose)
    return () => {
      window.removeEventListener('popstate', onClose)
      window.removeEventListener('hashchange', onClose)
    }
  }, [onClose])

  const handleCloseAutoFocus = React.useCallback(
    (event: Event) => {
      onCloseAutoFocus?.(event)
      if (event.defaultPrevented) return
      event.preventDefault()
      if (typeof document === 'undefined' || getOpenOverlayCount() > openOverlayCountAtMountRef.current) return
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
      const target =
        preferred !== null && isElementVisiblyFocusable(preferred, contentRef.current)
          ? preferred
          : findFallbackFocusTarget({ container: snapshot.container, ancestors: snapshot.ancestors, excludeRoot: contentRef.current })
      target?.focus({ preventScroll: true })
    },
    [onCloseAutoFocus, returnFocusRef, returnFocusTarget],
  )

  const anchorNode = (
    <DropdownMenuTrigger asChild>
      <span
        aria-hidden="true"
        tabIndex={-1}
        className="helmx-context-menu-anchor"
        style={{ '--helmx-context-x': `${point.x}px`, '--helmx-context-y': `${point.y}px` } as React.CSSProperties}
      />
    </DropdownMenuTrigger>
  )
  const portalHost = portalled && !inline && typeof window !== 'undefined' && typeof document !== 'undefined' ? (portalContainer ?? document.body) : null
  const contentNode = (
    <DropdownMenuContent
      ref={(node) => {
        contentRef.current = node
        assignRef(forwardedRef, node)
      }}
      portalled={false}
      side={side}
      align={align}
      sideOffset={sideOffset}
      alignOffset={alignOffset}
      collisionPadding={collisionPadding}
      className={joinClass('helmx-context-menu-content', className)}
      onCloseAutoFocus={handleCloseAutoFocus}
      onContextMenu={(e) => {
        onContextMenu?.(e)
        if (!e.defaultPrevented && !e.shiftKey) e.preventDefault()
      }}
      {...contentProps}
    >
      {children}
    </DropdownMenuContent>
  )

  return (
    <DropdownMenu open modal={modal} onOpenChange={(nextOpen) => { if (!nextOpen) onClose() }}>
      {portalHost !== null ? createPortal(anchorNode, portalHost) : anchorNode}
      {portalled ? <DropdownMenuPortal container={container} inline={inline}>{contentNode}</DropdownMenuPortal> : contentNode}
    </DropdownMenu>
  )
}

export const PointDropdownMenu = React.forwardRef<React.ComponentRef<typeof DropdownMenuContent>, PointDropdownMenuProps>(
  ({ point, ...props }, ref) => (point === null ? null : <MountedPointDropdownMenu key={`${point.x},${point.y}`} point={point} forwardedRef={ref} {...props} />),
)
PointDropdownMenu.displayName = 'PointDropdownMenu'
