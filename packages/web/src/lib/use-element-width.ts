import { useCallback, useEffect, useState } from 'react'

/** Observes an element's inline width; returns 0 until ResizeObserver / layout reports a value. */
export function useElementWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [el, setEl] = useState<T | null>(null)
  const [width, setWidth] = useState(0)
  const assign = useCallback((node: T | null): void => { setEl(node) }, [])
  useEffect(() => {
    if (el === null || typeof window === 'undefined') return
    const read = (): void => {
      const rect = el.getBoundingClientRect()
      const next = rect.width > 0 ? rect.width : el.clientWidth
      setWidth((prev) => (Math.abs(prev - next) < 0.5 ? prev : next))
    }
    read()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(read) : null
    ro?.observe(el)
    window.addEventListener('resize', read)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', read)
    }
  }, [el])
  return [assign, width]
}
