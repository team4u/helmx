import { StatusLight } from './StatusLight.js'
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { IconButton } from './Button.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { clampWindowRect, readWindowBounds } from './modal-window-geometry.js'
import { useWindowControlsBottom } from './window-viewport.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { findFallbackFocusTarget } from './primitive-helpers.js'
import {
  clampModalDockRatio,
  DEFAULT_MODAL_DOCK_RATIO,
  formatModalDockWidthCss,
  MAX_MODAL_DOCK_RATIO,
  MIN_MODAL_DOCK_RATIO,
  MODAL_DOCK_RATIO_STEP,
  ModalWindowManagerContext,
  ModalWindowRegistry,
  stepModalDockRatio,
  useModalWindowRegistry,
  useModalWindowSnapshot,
  type ModalWindowEntry,
} from './modal-window-model.js'

export interface ModalWindowProviderProps {
  canDock?: boolean
  initialDockRatio?: number
  onDockActivate?: () => void
  onDockRatioCommit?: (ratio: number) => void
  registry?: ModalWindowRegistry
  hideFloatingWindows?: boolean
  children: ReactNode
}

export function ModalWindowProvider({
  canDock = true,
  initialDockRatio = DEFAULT_MODAL_DOCK_RATIO,
  onDockActivate,
  onDockRatioCommit,
  registry: externalRegistry,
  hideFloatingWindows = false,
  children,
}: ModalWindowProviderProps): ReactNode {
  const [internalRegistry] = useState(
    () => new ModalWindowRegistry({ canDock, initialDockRatio, onDockActivate, onDockRatioCommit }),
  )
  const registry = externalRegistry ?? internalRegistry

  useEffect(() => {
    registry.setCallbacks({ onDockActivate, onDockRatioCommit })
  }, [registry, onDockActivate, onDockRatioCommit])

  useEffect(() => {
    registry.setCanDock(canDock)
  }, [registry, canDock])

  useIsomorphicLayoutEffect(() => {
    registry.setFloatingWindowsHidden(hideFloatingWindows)
  }, [registry, hideFloatingWindows])

  return <ModalWindowManagerContext.Provider value={registry}>{children}</ModalWindowManagerContext.Provider>
}

export interface ModalDockStageSlotProps {
  ariaLabel?: string
  resizeHint?: string
}

export function ModalDockStageSlot({ ariaLabel, resizeHint }: ModalDockStageSlotProps = {}): ReactNode {
  const t = useUiTranslator()
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()
  const activePointerIdRef = useRef<number | null>(null)
  const latestRatioRef = useRef(snap.dockRatio)
  latestRatioRef.current = snap.dockRatio

  if (registry === null || !snap.canDock || snap.dockedEntry === null) return null

  const finishDrag = (el: HTMLDivElement, pointerId: number | null) => {
    const activeId = activePointerIdRef.current
    if (activeId === null) return
    activePointerIdRef.current = null
    if (pointerId !== null && pointerId === activeId) {
      try {
        if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId)
      } catch {
        // Ignore release errors when unmounted or capture already ended.
      }
    }
    registry.setResizingDock(false)
    registry.commitDockRatio(latestRatioRef.current)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next =
      event.key === 'ArrowLeft'
        ? stepModalDockRatio(snap.dockRatio, MODAL_DOCK_RATIO_STEP)
        : event.key === 'ArrowRight'
          ? stepModalDockRatio(snap.dockRatio, -MODAL_DOCK_RATIO_STEP)
          : event.key === 'Home'
            ? MIN_MODAL_DOCK_RATIO
            : event.key === 'End'
              ? MAX_MODAL_DOCK_RATIO
              : event.key === 'Enter' || event.key === '0'
                ? DEFAULT_MODAL_DOCK_RATIO
                : null
    if (next === null) return
    event.preventDefault()
    latestRatioRef.current = next
    registry.commitDockRatio(next)
  }

  const slotStyle = { '--helmx-modal-dock-width': formatModalDockWidthCss(snap.dockRatio) } as CSSProperties

  return (
    <div className="helmx-modal-dock-stage" style={slotStyle} data-resizing={snap.resizingDock ? 'true' : undefined}>
      <div
        role="separator"
        tabIndex={0}
        className="helmx-modal-dock-resizer"
        aria-orientation="vertical"
        aria-label={ariaLabel ?? t(uiCopy.resizeDockAria)}
        aria-valuemin={Math.round(MIN_MODAL_DOCK_RATIO * 100)}
        aria-valuemax={Math.round(MAX_MODAL_DOCK_RATIO * 100)}
        aria-valuenow={Math.round(clampModalDockRatio(snap.dockRatio) * 100)}
        title={resizeHint ?? t(uiCopy.resizeDockHint)}
        data-dragging={snap.resizingDock ? 'true' : undefined}
        onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
          if (event.button !== 0) return
          event.preventDefault()
          activePointerIdRef.current = event.pointerId
          try {
            event.currentTarget.setPointerCapture?.(event.pointerId)
          } catch {
            // Pointer capture unavailable.
          }
          registry.setResizingDock(true)
        }}
        onPointerMove={(event: PointerEvent<HTMLDivElement>) => {
          if (activePointerIdRef.current === null || event.pointerId !== activePointerIdRef.current) return
          const w = typeof window !== 'undefined' ? window.innerWidth : 0
          if (w <= 0) return
          const next = clampModalDockRatio((w - event.clientX) / w)
          latestRatioRef.current = next
          registry.setDockRatio(next)
        }}
        onPointerUp={(e: PointerEvent<HTMLDivElement>) => { if (e.pointerId === activePointerIdRef.current) finishDrag(e.currentTarget, e.pointerId) }}
        onPointerCancel={(e: PointerEvent<HTMLDivElement>) => { if (e.pointerId === activePointerIdRef.current) finishDrag(e.currentTarget, e.pointerId) }}
        onLostPointerCapture={(e) => finishDrag(e.currentTarget, null)}
        onDoubleClick={() => {
          latestRatioRef.current = DEFAULT_MODAL_DOCK_RATIO
          registry.commitDockRatio(DEFAULT_MODAL_DOCK_RATIO)
        }}
        onKeyDown={handleKeyDown}
      />
      <div className="helmx-modal-dock-slot" aria-hidden="true" />
    </div>
  )
}

export interface ModalMinimizedBarProps {
  regionLabel?: string
}

function MinimizedWindowItem({ entry, registry, regionRef, nextId }: {
  entry: ModalWindowEntry
  registry: ModalWindowRegistry
  regionRef: { current: HTMLDivElement | null }
  nextId?: string
}): ReactNode {
  const t = useUiTranslator()
  const top = useWindowControlsBottom()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const press = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const dragged = useRef(false)
  const [dragging, setDragging] = useState(false)
  const clearHover = () => clearTimeout(timer.current)
  useEffect(() => clearHover, [])

  const label = entry.titleText || t(uiCopy.restoreWindow)
  const icon = typeof entry.icon === 'string' ? <HelmxIcon name={entry.icon || 'layers'} size={13} /> : entry.icon ?? <HelmxIcon name="layers" size={13} />
  const canDrag = entry.canFloat && !entry.closeDisabled
  const resetDrag = () => {
    press.current = null
    setDragging(false)
  }
  const preserveFocus = (event: { preventDefault(): void }) => { if (entry.canFloat) event.preventDefault() }

  return (
    <div className="helmx-modal-minimized-item" data-dragging={dragging || undefined}
      onPointerEnter={(event) => {
        if (!entry.canFloat || event.pointerType === 'touch' || event.buttons !== 0) return
        const anchor = event.currentTarget
        if (registry.getSnapshot().peek?.id === entry.id) registry.cancelPeekDismiss()
        else timer.current = setTimeout(() => { if (anchor.isConnected) registry.showPeek(entry.id, anchor) }, 300)
      }}
      onPointerLeave={() => {
        clearHover()
        if (registry.getSnapshot().peek?.id === entry.id) registry.schedulePeekDismiss()
      }}>
      <button
        type="button" className="helmx-modal-minimized-restore" data-modal-restore-id={entry.id}
        data-floatable={canDrag || undefined}
        title={`${t(uiCopy.restoreWindow)}: ${label}`} aria-label={`${t(uiCopy.restoreWindow)}: ${label}`}
        onMouseDown={preserveFocus}
        onPointerDown={(event) => {
          dragged.current = false
          clearHover()
          registry.clearPeek()
          if (!canDrag || event.button !== 0 || event.pointerType === 'touch') return
          press.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }}
        onPointerMove={(event) => {
          const start = press.current
          if (!start || start.pointerId !== event.pointerId) return
          if (Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 6) {
            dragged.current = true
            setDragging(true)
          }
        }}
        onPointerUp={(event) => {
          if (press.current?.pointerId !== event.pointerId) return
          resetDrag()
          const shelf = regionRef.current?.getBoundingClientRect()
          if (!dragged.current || !shelf || (event.clientX >= shelf.left && event.clientX <= shelf.right && event.clientY >= shelf.top && event.clientY <= shelf.bottom)) return
          const { width, height } = entry.floatingRect ?? entry.floatingSize
          registry.moveFloating(entry.id, clampWindowRect({ x: event.clientX - width / 2, y: event.clientY - 18, width, height }, readWindowBounds(top)))
        }}
        onPointerCancel={resetDrag}
        onLostPointerCapture={resetDrag}
        onClick={(event) => {
          if (!dragged.current || event.detail === 0) registry.restore(entry.id)
          dragged.current = false
        }}>
        <span className="helmx-modal-minimized-icon" aria-hidden="true">{icon}</span>
        <span className="helmx-modal-minimized-title">{label}</span>
        {entry.statusTone && <StatusLight tone={entry.statusTone} size="sm" decorative />}
      </button>
      <IconButton icon="x" size="xs" variant="ghost" className="helmx-modal-minimized-close" label={`${t(uiCopy.close)}: ${label}`}
        disabled={entry.closeDisabled} onMouseDown={preserveFocus}
        onClick={(event) => {
          const item = event.currentTarget.parentElement
          const hadFocus = item?.contains(document.activeElement) === true
          entry.close()
          if (!hadFocus) return
          const sibling = Array.from(regionRef.current?.querySelectorAll<HTMLButtonElement>('[data-modal-restore-id]') ?? [])
            .find((button) => button.getAttribute('data-modal-restore-id') === nextId)
          ;(sibling ?? findFallbackFocusTarget({ excludeRoot: item }))?.focus({ preventScroll: true })
        }} />
    </div>
  )
}

export function ModalMinimizedBar({ regionLabel }: ModalMinimizedBarProps = {}): ReactNode {
  const t = useUiTranslator()
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()
  const regionRef = useRef<HTMLDivElement | null>(null)
  if (registry === null || snap.floatingWindowsHidden || snap.minimizedEntries.length === 0) return null

  return (
    <div ref={regionRef} className="helmx-modal-minimized-bar" role="region"
      aria-label={regionLabel ?? t(uiCopy.minimizedWindowsRegion)}
      onScroll={registry.clearPeek} onPointerDown={(event) => registry.noteShelfPointerDown(event.nativeEvent)}>
      {snap.minimizedEntries.map((entry, idx) => (
        <MinimizedWindowItem key={entry.id} entry={entry} registry={registry} regionRef={regionRef}
          nextId={(snap.minimizedEntries[idx + 1] ?? snap.minimizedEntries[idx - 1])?.id} />
      ))}
    </div>
  )
}
