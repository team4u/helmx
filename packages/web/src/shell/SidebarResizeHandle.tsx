import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { DEFAULT_SIDEBAR_WIDTH, SIDEBAR_WIDTH_STEP } from './sidebar-width-model.js'

export interface SidebarResizeHandleProps {
  width: number
  minWidth: number
  maxWidth: number
  onChange: (nextWidth: number) => void
  onCommit: (nextWidth: number) => void
  onCancel?: () => void
  onDraggingChange?: (dragging: boolean) => void
}

const clamp = (value: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, value)))

export function SidebarResizeHandle({
  width,
  minWidth,
  maxWidth,
  onChange,
  onCommit,
  onCancel,
  onDraggingChange,
}: SidebarResizeHandleProps) {
  const { t } = useWebLocale()
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef({ pointerId: null as number | null, startX: 0, startWidth: width, moved: false, latest: width })
  dragRef.current.latest = width

  const finishDrag = (el: HTMLDivElement, pointerId: number | null) => {
    const d = dragRef.current
    if (d.pointerId === null) return
    const activeId = d.pointerId
    const didMove = d.moved
    d.pointerId = null
    d.moved = false
    if (pointerId !== null && pointerId === activeId) {
      try {
        if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId)
      } catch {
        // Ignore release errors when element unmounted or capture already lost.
      }
    }
    setDragging(false)
    onDraggingChange?.(false)
    if (didMove) onCommit(d.latest)
    else onCancel?.()
  }

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: width, moved: false, latest: width }
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId)
    } catch {
      // Fallback gracefully without pointer capture.
    }
    setDragging(true)
    onDraggingChange?.(true)
  }

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (d.pointerId === null || e.pointerId !== d.pointerId) return
    const next = clamp(d.startWidth + (e.clientX - d.startX), minWidth, maxWidth)
    if (next !== d.latest) {
      d.moved = true
      d.latest = next
      onChange(next)
    }
  }

  const commitWidth = (next: number) => {
    dragRef.current.latest = next
    onCommit(next)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const cur = dragRef.current.latest
    const next =
      e.key === 'ArrowLeft'
        ? clamp(cur - SIDEBAR_WIDTH_STEP, minWidth, maxWidth)
        : e.key === 'ArrowRight'
          ? clamp(cur + SIDEBAR_WIDTH_STEP, minWidth, maxWidth)
          : e.key === 'Home'
            ? minWidth
            : e.key === 'End'
              ? maxWidth
              : e.key === 'Enter' || e.key === '0'
                ? clamp(DEFAULT_SIDEBAR_WIDTH, minWidth, maxWidth)
                : null
    if (next === null) return
    e.preventDefault()
    commitWidth(next)
  }

  const effectiveWidth = clamp(width, minWidth, maxWidth)

  return (
    <div
      role="separator"
      tabIndex={0}
      className="helmx-sidebar-resizer"
      aria-orientation="vertical"
      aria-label={t('shell.sidebar.resizeAria')}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={effectiveWidth}
      aria-valuetext={`${effectiveWidth}px`}
      title={t('shell.sidebar.resizeHint')}
      data-dragging={dragging ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => e.pointerId === dragRef.current.pointerId && finishDrag(e.currentTarget, e.pointerId)}
      onPointerCancel={(e) => e.pointerId === dragRef.current.pointerId && finishDrag(e.currentTarget, e.pointerId)}
      onLostPointerCapture={(e) => finishDrag(e.currentTarget, null)}
      onDoubleClick={() => commitWidth(clamp(DEFAULT_SIDEBAR_WIDTH, minWidth, maxWidth))}
      onKeyDown={handleKeyDown}
    />
  )
}
