/**
 * Host workbench stage mounts for `<ModalDialog dockable>` windowing:
 * - `ModalWindowProvider`: supplies a shared `ModalWindowRegistry` to host & plugin dialogs;
 * - `ModalDockStageSlot`: reserves the right-hand flex column + accessible resize divider
 *   inside `.helmx-shell` whenever a dialog is actively docked;
 * - `ModalMinimizedBar`: inline Quiet Surface shelf bar for parked/minimized windows
 *   (sibling restore + close buttons, zero nested interactive elements). Its root records every native
 *   `pointerdown` in the registry (`noteShelfPointerDown`) so dockable dialogs can tell a restore tap on
 *   the shelf apart from an outside tap: Radix defers `pointerDownOutside` to the ensuing `click`, by which
 *   time the shelf may already be unmounted, so only event identity survives.
 *
 * Exports components and TS types only (Fast Refresh compliant).
 */
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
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
  /** Whether the current viewport supports side-by-side docking (default true). */
  canDock?: boolean
  /** Initial dock width fraction of viewport (`0.24..0.66`). */
  initialDockRatio?: number
  /** Fired when a window enters `'docked'` mode while `canDock` is true (e.g. to collapse a docked drawer). */
  onDockActivate?: () => void
  /** Fired when the user finishes dragging or keyboard-stepping the dock width ratio. */
  onDockRatioCommit?: (ratio: number) => void
  /** Optional external registry instance (for deterministic tests). */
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
    () =>
      new ModalWindowRegistry({
        canDock,
        initialDockRatio,
        onDockActivate,
        onDockRatioCommit,
      }),
  )
  const registry = externalRegistry ?? internalRegistry

  useEffect(() => {
    registry.setCallbacks({ onDockActivate, onDockRatioCommit })
  }, [registry, onDockActivate, onDockRatioCommit])

  useEffect(() => {
    registry.setCanDock(canDock)
  }, [registry, canDock])

  return (
    <ModalWindowManagerContext.Provider value={registry}>
      {children}
    </ModalWindowManagerContext.Provider>
  )
}

export interface ModalDockStageSlotProps {
  ariaLabel?: string
  resizeHint?: string
}

export function ModalDockStageSlot({
  ariaLabel,
  resizeHint,
}: ModalDockStageSlotProps = {}): ReactNode {
  const t = useUiTranslator()
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()
  const activePointerIdRef = useRef<number | null>(null)
  const latestRatioRef = useRef(snap.dockRatio)
  latestRatioRef.current = snap.dockRatio

  if (registry === null || !snap.canDock || snap.dockedEntry === null) {
    return null
  }

  const finishDrag = (el: HTMLDivElement, pointerId: number | null) => {
    if (activePointerIdRef.current === null) return
    const activeId = activePointerIdRef.current
    activePointerIdRef.current = null
    if (pointerId !== null && pointerId === activeId) {
      try {
        if (el.hasPointerCapture?.(pointerId)) {
          el.releasePointerCapture(pointerId)
        }
      } catch {
        // Ignore release errors if element unmounted or capture already ended.
      }
    }
    registry.setResizingDock(false)
    registry.commitDockRatio(latestRatioRef.current)
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    activePointerIdRef.current = event.pointerId
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Fallback gracefully when pointer capture is unavailable.
    }
    registry.setResizingDock(true)
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current === null || event.pointerId !== activePointerIdRef.current) return
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 0
    if (viewportWidth <= 0) return
    const next = clampModalDockRatio((viewportWidth - event.clientX) / viewportWidth)
    latestRatioRef.current = next
    registry.setDockRatio(next)
  }

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== activePointerIdRef.current) return
    finishDrag(event.currentTarget, event.pointerId)
  }

  const handleDoubleClick = () => {
    latestRatioRef.current = DEFAULT_MODAL_DOCK_RATIO
    registry.commitDockRatio(DEFAULT_MODAL_DOCK_RATIO)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null
    // Moving divider left widens the right-docked panel; moving right narrows it.
    if (event.key === 'ArrowLeft') {
      next = stepModalDockRatio(snap.dockRatio, MODAL_DOCK_RATIO_STEP)
    } else if (event.key === 'ArrowRight') {
      next = stepModalDockRatio(snap.dockRatio, -MODAL_DOCK_RATIO_STEP)
    } else if (event.key === 'Home') {
      next = MIN_MODAL_DOCK_RATIO
    } else if (event.key === 'End') {
      next = MAX_MODAL_DOCK_RATIO
    } else if (event.key === 'Enter' || event.key === '0') {
      next = DEFAULT_MODAL_DOCK_RATIO
    }
    if (next === null) return
    event.preventDefault()
    latestRatioRef.current = next
    registry.commitDockRatio(next)
  }

  const widthCss = formatModalDockWidthCss(snap.dockRatio)
  const percent = Math.round(clampModalDockRatio(snap.dockRatio) * 100)
  const slotStyle = { '--helmx-modal-dock-width': widthCss } as CSSProperties

  return (
    <div
      className="helmx-modal-dock-stage"
      style={slotStyle}
      data-resizing={snap.resizingDock ? 'true' : undefined}
    >
      <div
        role="separator"
        tabIndex={0}
        className="helmx-modal-dock-resizer"
        aria-orientation="vertical"
        aria-label={ariaLabel ?? t(uiCopy.resizeDockAria)}
        aria-valuemin={Math.round(MIN_MODAL_DOCK_RATIO * 100)}
        aria-valuemax={Math.round(MAX_MODAL_DOCK_RATIO * 100)}
        aria-valuenow={percent}
        title={resizeHint ?? t(uiCopy.resizeDockHint)}
        data-dragging={snap.resizingDock ? 'true' : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onLostPointerCapture={(event) => finishDrag(event.currentTarget, null)}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
      />
      <div className="helmx-modal-dock-slot" aria-hidden="true" />
    </div>
  )
}

export interface ModalMinimizedBarProps {
  regionLabel?: string
}

export function ModalMinimizedBar({
  regionLabel,
}: ModalMinimizedBarProps = {}): ReactNode {
  const t = useUiTranslator()
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()

  if (registry === null || snap.minimizedEntries.length === 0) {
    return null
  }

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
            ? entry.icon !== ''
              ? <HelmxIcon name={entry.icon} size={13} />
              : <HelmxIcon name="layers" size={13} />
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
              <span className="helmx-modal-minimized-icon" aria-hidden="true">
                {renderedIcon}
              </span>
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
                if (typeof document !== 'undefined') {
                  if (siblingEntry !== undefined) {
                    const siblingBtn = Array.from(
                      document.querySelectorAll<HTMLButtonElement>('[data-modal-restore-id]'),
                    ).find((btn) => btn.getAttribute('data-modal-restore-id') === siblingEntry.id)
                    if (siblingBtn !== undefined && siblingBtn.isConnected) {
                      siblingBtn.focus({ preventScroll: true })
                      return
                    }
                  }
                  if (document.activeElement === document.body || document.activeElement === null) {
                    findFallbackFocusTarget()?.focus({ preventScroll: true })
                  }
                }
              }}
            />
          </div>
        )
      })}
    </div>
  )
}
