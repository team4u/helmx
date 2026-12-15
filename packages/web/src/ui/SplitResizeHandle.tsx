import { useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  clampSplitRatio, DEFAULT_SPLIT_RATIO, MAX_SPLIT_RATIO, MIN_SPLIT_RATIO,
  SPLIT_RATIO_STEP, stepSplitRatio,
} from '../shell/split-ratio-model.js'

export interface SplitResizeHandleProps {
  ratio: number
  containerRef: RefObject<HTMLDivElement | null>
  onChange: (nextRatio: number) => void
  onCommit: (nextRatio: number) => void
  onDraggingChange?: (dragging: boolean) => void
}

export function SplitResizeHandle({
  ratio, containerRef, onChange, onCommit, onDraggingChange,
}: SplitResizeHandleProps) {
  const { t } = useWebLocale()
  const [dragging, setDragging] = useState(false)
  const activePointerIdRef = useRef<number | null>(null)
  const latestRatioRef = useRef(ratio)
  latestRatioRef.current = ratio

  const applyAndCommit = (next: number) => {
    latestRatioRef.current = next
    onChange(next)
    onCommit(next)
  }

  const finishDrag = (el: HTMLDivElement, pointerId: number | null) => {
    if (activePointerIdRef.current === null) return
    const activeId = activePointerIdRef.current
    activePointerIdRef.current = null
    if (pointerId !== null && pointerId === activeId) {
      try { if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId) } catch { /* ignore */ }
    }
    setDragging(false)
    onDraggingChange?.(false)
    onCommit(latestRatioRef.current)
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    activePointerIdRef.current = event.pointerId
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
    setDragging(true)
    onDraggingChange?.(true)
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current === null || event.pointerId !== activePointerIdRef.current) return
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const next = clampSplitRatio((event.clientX - rect.left) / rect.width)
    latestRatioRef.current = next
    onChange(next)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next =
      event.key === 'ArrowLeft' ? stepSplitRatio(ratio, -SPLIT_RATIO_STEP)
      : event.key === 'ArrowRight' ? stepSplitRatio(ratio, SPLIT_RATIO_STEP)
      : event.key === 'Home' ? MIN_SPLIT_RATIO
      : event.key === 'End' ? MAX_SPLIT_RATIO
      : event.key === 'Enter' || event.key === '0' ? DEFAULT_SPLIT_RATIO
      : null
    if (next === null) return
    event.preventDefault()
    applyAndCommit(next)
  }

  return (
    <div
      role="separator" tabIndex={0} className="helmx-split-resizer"
      aria-orientation="vertical" aria-label={t('shell.split.resizeAria')}
      aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
      aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
      aria-valuenow={Math.round(clampSplitRatio(ratio) * 100)}
      title={t('shell.split.resizeHint')}
      data-dragging={dragging ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => { if (e.pointerId === activePointerIdRef.current) finishDrag(e.currentTarget, e.pointerId) }}
      onPointerCancel={(e) => { if (e.pointerId === activePointerIdRef.current) finishDrag(e.currentTarget, e.pointerId) }}
      onLostPointerCapture={(e) => finishDrag(e.currentTarget, null)}
      onDoubleClick={() => applyAndCommit(DEFAULT_SPLIT_RATIO)}
      onKeyDown={handleKeyDown}
    />
  )
}
