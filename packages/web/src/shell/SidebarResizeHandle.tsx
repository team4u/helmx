/**
 * Desktop navigation sidebar vertical resize handle:
 * - Quiet Surface 1px hairline with 9px hit zone (`::before`) and hover/drag/focus highlight (`::after`);
 * - Delta-based pointer drag (`setPointerCapture`) avoiding initial-grab jitter;
 * - Double-click resets to the default 296px width;
 * - Accessible keyboard resizing (`ArrowLeft`, `ArrowRight`, `Home`, `End`, `Enter`, `0`);
 * - Fast Refresh compliant (component + TS type exports only).
 */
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

function clampToBounds(value: number, minWidth: number, maxWidth: number): number {
  return Math.round(Math.min(maxWidth, Math.max(minWidth, value)))
}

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
  const activePointerIdRef = useRef<number | null>(null)
  const dragStartXRef = useRef(0)
  const dragStartWidthRef = useRef(width)
  const dragMovedRef = useRef(false)
  const latestWidthRef = useRef(width)
  latestWidthRef.current = width

  const finishDrag = (el: HTMLDivElement, pointerId: number | null) => {
    if (activePointerIdRef.current === null) return
    const activeId = activePointerIdRef.current
    const didMove = dragMovedRef.current
    activePointerIdRef.current = null
    dragMovedRef.current = false
    if (pointerId !== null && pointerId === activeId) {
      try {
        if (el.hasPointerCapture?.(pointerId)) {
          el.releasePointerCapture(pointerId)
        }
      } catch {
        // Ignore release errors when element unmounted or capture already lost.
      }
    }
    setDragging(false)
    onDraggingChange?.(false)
    if (didMove) {
      onCommit(latestWidthRef.current)
    } else {
      onCancel?.()
    }
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    activePointerIdRef.current = event.pointerId
    dragStartXRef.current = event.clientX
    dragStartWidthRef.current = width
    dragMovedRef.current = false
    latestWidthRef.current = width
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Fallback gracefully in environments without pointer capture support.
    }
    setDragging(true)
    onDraggingChange?.(true)
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current === null || event.pointerId !== activePointerIdRef.current) return
    const next = clampToBounds(dragStartWidthRef.current + (event.clientX - dragStartXRef.current), minWidth, maxWidth)
    if (next !== latestWidthRef.current) {
      dragMovedRef.current = true
      latestWidthRef.current = next
      onChange(next)
    }
  }

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== activePointerIdRef.current) return
    finishDrag(event.currentTarget, event.pointerId)
  }

  const handleDoubleClick = () => {
    const resetWidth = clampToBounds(DEFAULT_SIDEBAR_WIDTH, minWidth, maxWidth)
    latestWidthRef.current = resetWidth
    onCommit(resetWidth)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    let next: number | null = null
    if (event.key === 'ArrowLeft') {
      next = clampToBounds(latestWidthRef.current - SIDEBAR_WIDTH_STEP, minWidth, maxWidth)
    } else if (event.key === 'ArrowRight') {
      next = clampToBounds(latestWidthRef.current + SIDEBAR_WIDTH_STEP, minWidth, maxWidth)
    } else if (event.key === 'Home') {
      next = minWidth
    } else if (event.key === 'End') {
      next = maxWidth
    } else if (event.key === 'Enter' || event.key === '0') {
      next = clampToBounds(DEFAULT_SIDEBAR_WIDTH, minWidth, maxWidth)
    }
    if (next === null) return
    event.preventDefault()
    latestWidthRef.current = next
    onCommit(next)
  }

  const effectiveWidth = clampToBounds(width, minWidth, maxWidth)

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
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onLostPointerCapture={(event) => finishDrag(event.currentTarget, null)}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
    />
  )
}
