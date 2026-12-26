import { useRef, type PointerEvent } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, SIDEBAR_WIDTH_STEP, clampSidebarWidth, computeSidebarMaxWidth } from './sidebar-width-model.js'

export interface SidebarResizeHandleProps {
  width: number
  viewportWidth?: number
  dragging: boolean
  onDrag: (drag: { width?: number } | null) => void
  onCommit: (width: number) => void
}

export function SidebarResizeHandle({ width, viewportWidth, dragging, onDrag, onCommit }: SidebarResizeHandleProps) {
  const { t } = useWebLocale()
  const maxWidth = computeSidebarMaxWidth(viewportWidth)
  const pointer = useRef<{ id: number; startX: number; startWidth: number; moved: boolean } | null>(null)
  // Move and release (or multiple keys) can share a React batch.
  const latest = useRef(width)
  latest.current = width
  const commit = (value: number) => {
    latest.current = clampSidebarWidth(value, viewportWidth)
    onDrag(null)
    onCommit(latest.current)
  }
  const reset = () => commit(DEFAULT_SIDEBAR_WIDTH)
  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = pointer.current
    if (!drag || (event.type !== 'lostpointercapture' && drag.id !== event.pointerId)) return
    pointer.current = null
    if (event.type !== 'lostpointercapture') {
      const el = event.currentTarget
      try {
        if (el.hasPointerCapture?.(drag.id)) el.releasePointerCapture(drag.id)
      } catch {
        // Ignore release errors when element unmounted or capture already lost.
      }
    }
    onDrag(null)
    // A press without movement must preserve the saved width even if the viewport clamps it.
    if (drag.moved) onCommit(latest.current)
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      className="helmx-sidebar-resizer"
      aria-orientation="vertical"
      aria-label={t('shell.sidebar.resizeAria')}
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      aria-valuetext={`${width}px`}
      title={t('shell.sidebar.resizeHint')}
      data-dragging={dragging ? 'true' : undefined}
      onPointerDown={event => {
        if (event.button !== 0) return
        event.preventDefault()
        pointer.current = { id: event.pointerId, startX: event.clientX, startWidth: width, moved: false }
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId)
        } catch {
          // Continue tracking moves over the handle if capture is unavailable.
        }
        onDrag({})
      }}
      onPointerMove={event => {
        const drag = pointer.current
        if (!drag || event.pointerId !== drag.id) return
        const next = clampSidebarWidth(drag.startWidth + (event.clientX - drag.startX), viewportWidth)
        if (next === latest.current) return
        drag.moved = true
        latest.current = next
        onDrag({ width: next })
      }}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
      onDoubleClick={reset}
      onKeyDown={event => {
        if (event.metaKey || event.ctrlKey || event.altKey) return
        switch (event.key) {
          case 'ArrowLeft': commit(latest.current - SIDEBAR_WIDTH_STEP); break
          case 'ArrowRight': commit(latest.current + SIDEBAR_WIDTH_STEP); break
          case 'Home': commit(MIN_SIDEBAR_WIDTH); break
          case 'End': commit(maxWidth); break
          case 'Enter': case '0': reset(); break
          default: return
        }
        event.preventDefault()
      }}
    />
  )
}
