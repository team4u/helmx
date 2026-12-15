import { useLayoutEffect, useState, type RefObject } from 'react'

export const isComposerLongDraft = (text: string): boolean => text.length >= 120 || text.split('\n', 4).length === 4

export function useNarrowComposerContainer(ref: RefObject<HTMLElement | null>, maxWidthPx = 500): boolean {
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const sync = (): void => {
      const next = el.clientWidth > 0 && el.clientWidth <= maxWidthPx
      setNarrow((prev) => (prev === next ? prev : next))
    }
    sync()
    if (typeof window !== 'undefined') window.addEventListener('resize', sync)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync)
    ro?.observe(el)
    return () => { ro?.disconnect(); if (typeof window !== 'undefined') window.removeEventListener('resize', sync) }
  }, [ref, maxWidthPx])
  return narrow
}
