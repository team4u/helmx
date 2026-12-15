import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { IconButton } from './Button.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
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
} from './modal-window-model.js'

export interface ModalWindowProviderProps {
  canDock?: boolean
  initialDockRatio?: number
  onDockActivate?: () => void
  onDockRatioCommit?: (ratio: number) => void
  registry?: ModalWindowRegistry
  children: ReactNode
}

export function ModalWindowProvider({
  canDock = true,
  initialDockRatio = DEFAULT_MODAL_DOCK_RATIO,
  onDockActivate,
  onDockRatioCommit,
  registry: externalRegistry,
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

export function ModalMinimizedBar({ regionLabel }: ModalMinimizedBarProps = {}): ReactNode {
  const t = useUiTranslator()
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()
  if (registry === null || snap.minimizedEntries.length === 0) return null

  return (
    <div
      className="helmx-modal-minimized-bar"
      role="region"
      aria-label={regionLabel ?? t(uiCopy.minimizedWindowsRegion)}
      onPointerDown={(event) => registry.noteShelfPointerDown(event.nativeEvent)}
    >
      {snap.minimizedEntries.map((entry, idx) => {
        const label = entry.titleText !== '' ? entry.titleText : t(uiCopy.restoreWindow)
        const renderedIcon =
          typeof entry.icon === 'string'
            ? <HelmxIcon name={entry.icon || 'layers'} size={13} />
            : entry.icon ?? <HelmxIcon name="layers" size={13} />
        return (
          <div key={entry.id} className="helmx-modal-minimized-item">
            <button
              type="button"
              className="helmx-modal-minimized-restore"
              data-modal-restore-id={entry.id}
              title={`${t(uiCopy.restoreWindow)}: ${label}`}
              aria-label={`${t(uiCopy.restoreWindow)}: ${label}`}
              onClick={() => registry.restore(entry.id)}
            >
              <span className="helmx-modal-minimized-icon" aria-hidden="true">{renderedIcon}</span>
              <span className="helmx-modal-minimized-title">{label}</span>
            </button>
            <IconButton
              icon="x"
              size="xs"
              variant="ghost"
              className="helmx-modal-minimized-close"
              label={`${t(uiCopy.close)}: ${label}`}
              disabled={entry.closeDisabled}
              onClick={() => {
                const siblingEntry = snap.minimizedEntries[idx + 1] ?? snap.minimizedEntries[idx - 1]
                entry.close()
                if (typeof document === 'undefined') return
                if (siblingEntry !== undefined) {
                  const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-modal-restore-id]')).find(
                    (b) => b.getAttribute('data-modal-restore-id') === siblingEntry.id && b.isConnected,
                  )
                  if (btn !== undefined) {
                    btn.focus({ preventScroll: true })
                    return
                  }
                }
                if (document.activeElement === document.body || document.activeElement === null) {
                  findFallbackFocusTarget()?.focus({ preventScroll: true })
                }
              }}
            />
          </div>
        )
      })}
    </div>
  )
}
