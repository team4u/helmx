import { useState, type ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { WindowTopContext } from './window-viewport.js'

export function WindowViewportProvider({ titlebar, children }: { titlebar: HTMLElement | null; children: ReactNode }): ReactNode {
  const [top, setTop] = useState(0)

  useIsomorphicLayoutEffect(() => {
    const measure = () => setTop(titlebar?.getBoundingClientRect().height ?? 0)
    measure()
    if (titlebar === null || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(titlebar)
    return () => observer.disconnect()
  }, [titlebar])

  return <WindowTopContext.Provider value={top}>{children}</WindowTopContext.Provider>
}
