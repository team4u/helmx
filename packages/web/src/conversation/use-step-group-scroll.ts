import { useCallback, useRef, useState, type TouchEvent, type UIEvent, type WheelEvent } from 'react'
import { DISCLOSURE_SCROLLING_ATTR, useIsomorphicLayoutEffect } from '@helmx/ui'
import type { ProcessRecord } from './turn-presentation.js'

const BOTTOM_TOLERANCE = 8
const distanceFromBottom = (element: HTMLElement) => element.scrollHeight - element.scrollTop - element.clientHeight

export function useStepGroupScroll({ enabled, live, records, onInspect }: {
  enabled: boolean
  live: boolean
  records: readonly ProcessRecord[]
  onInspect: () => void
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const lastTop = useRef(0)
  const touchY = useRef<number | undefined>(undefined)
  const previousRecords = useRef(records)
  const wasEnabled = useRef(false)
  const [showLatest, setShowLatest] = useState(false)

  const scrollToEnd = useCallback(() => {
    const element = viewportRef.current
    if (!element) return
    element.scrollTop = element.scrollHeight
    lastTop.current = element.scrollTop
  }, [])
  const followLatest = () => {
    following.current = true
    scrollToEnd()
    viewportRef.current?.focus({ preventScroll: true })
    setShowLatest(false)
  }
  const inspect = () => {
    following.current = false
    onInspect()
  }
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (enabled && event.deltaY < 0 && event.currentTarget.scrollTop > 0) following.current = false
  }
  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    touchY.current = event.touches[0]?.clientY
  }
  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const y = event.touches[0]?.clientY
    if (enabled && event.currentTarget.scrollTop > 0 && y !== undefined && touchY.current !== undefined && y > touchY.current) following.current = false
    touchY.current = y
  }
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!enabled) return
    const element = event.currentTarget
    const top = element.scrollTop
    const moved = top - lastTop.current
    const programmatic = element.hasAttribute(DISCLOSURE_SCROLLING_ATTR)
    lastTop.current = top
    if (moved < 0 && !programmatic && distanceFromBottom(element) > 0) inspect()
    if (distanceFromBottom(element) <= BOTTOM_TOLERANCE) {
      if (moved > 0 && !programmatic) following.current = true
      setShowLatest(false)
    }
  }

  useIsomorphicLayoutEffect(() => {
    const previous = previousRecords.current
    const entering = enabled && !wasEnabled.current
    previousRecords.current = records
    wasEnabled.current = enabled
    const viewport = viewportRef.current
    if (!enabled || !viewport) return
    if (live && following.current) scrollToEnd()
    else if (!following.current) {
      if (entering) {
        viewport.scrollTop = lastTop.current
        lastTop.current = viewport.scrollTop
      }
      const changed = previous.length !== records.length || records.some((step, index) => {
        const old = previous[index]
        if (!old || old.kind !== step.kind || old.key !== step.key) return true
        switch (step.kind) {
          case 'thinking': return old.kind !== 'thinking' || step.thinking.text !== old.thinking.text
          case 'tool': return old.kind !== 'tool' || step.tool.status !== old.tool.status || step.tool.resultText !== old.tool.resultText
          case 'text': return old.kind !== 'text' || step.text !== old.text
          case 'failure': return old.kind !== 'failure' || step.attempts.length !== old.attempts.length
        }
      })
      if (live && changed && distanceFromBottom(viewport) > BOTTOM_TOLERANCE) setShowLatest(true)
    }
  }, [enabled, live, records, scrollToEnd])

  useIsomorphicLayoutEffect(() => {
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!enabled || !viewport || !content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (live && following.current) scrollToEnd()
      // Changes to prose and plugin rows can grow the list without a new tool event.
      setShowLatest(!following.current && distanceFromBottom(viewport) > BOTTOM_TOLERANCE)
    })
    observer.observe(viewport)
    observer.observe(content)
    return () => observer.disconnect()
  }, [enabled, live, scrollToEnd])

  return { viewportRef, contentRef, onScroll, onWheel, onTouchStart, onTouchMove, inspect, followLatest, showLatest }
}
