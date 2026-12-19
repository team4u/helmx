import { useCallback, useRef, useState, type UIEvent, type WheelEvent } from 'react'
import { DISCLOSURE_SCROLLING_ATTR, useIsomorphicLayoutEffect } from '@helmx/ui'
import type { FoldableStep } from './timeline-model.js'

const BOTTOM_TOLERANCE = 8
const distanceFromBottom = (element: HTMLElement) => element.scrollHeight - element.scrollTop - element.clientHeight

export function useStepGroupScroll({ enabled, live, steps, onInspect, onReadingChange }: {
  enabled: boolean
  live: boolean
  steps: readonly FoldableStep[]
  onInspect: () => void
  onReadingChange: (reading: boolean) => void
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const lastTop = useRef(0)
  const previousSteps = useRef(steps)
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
    onReadingChange(false)
    setShowLatest(false)
  }
  const inspect = () => {
    following.current = false
    onInspect()
  }
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (enabled && event.deltaY < 0 && event.currentTarget.scrollTop > 0) following.current = false
  }
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!enabled) return
    const element = event.currentTarget
    const top = element.scrollTop
    const moved = top - lastTop.current
    const programmatic = element.hasAttribute(DISCLOSURE_SCROLLING_ATTR)
    lastTop.current = top
    if (distanceFromBottom(element) <= BOTTOM_TOLERANCE) {
      if (moved > 0 && !programmatic) following.current = true
      onReadingChange(false)
      setShowLatest(false)
    } else if (moved < 0 && !programmatic) {
      inspect()
      onReadingChange(true)
    }
  }

  useIsomorphicLayoutEffect(() => {
    const previous = previousSteps.current
    const entering = enabled && !wasEnabled.current
    previousSteps.current = steps
    wasEnabled.current = enabled
    const viewport = viewportRef.current
    if (!enabled || !viewport) return
    if (live && following.current) scrollToEnd()
    else if (!following.current) {
      if (entering) {
        viewport.scrollTop = lastTop.current
        lastTop.current = viewport.scrollTop
      }
      const changed = previous.length !== steps.length || steps.some((step, index) => {
        const old = previous[index]
        return step.kind === 'thinking'
          ? old?.kind !== 'thinking' || step.thinking.key !== old.thinking.key || step.thinking.text !== old.thinking.text
          : old?.kind !== 'tool' || step.tool.key !== old.tool.key || step.tool.status !== old.tool.status || step.tool.resultText !== old.tool.resultText
      })
      if (live && changed && distanceFromBottom(viewport) > BOTTOM_TOLERANCE) setShowLatest(true)
    }
  }, [enabled, live, steps, scrollToEnd])

  useIsomorphicLayoutEffect(() => {
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!enabled || !viewport || !content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (live && following.current) scrollToEnd()
      if (distanceFromBottom(viewport) <= BOTTOM_TOLERANCE) {
        onReadingChange(false)
        setShowLatest(false)
      }
    })
    observer.observe(viewport)
    observer.observe(content)
    return () => observer.disconnect()
  }, [enabled, live, scrollToEnd, onReadingChange])

  return { viewportRef, contentRef, onScroll, onWheel, inspect, followLatest, showLatest }
}
