import { useState, type ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { WindowControlsAreaContext, type WindowControlsArea } from './window-viewport.js'

export function WindowViewportProvider({ titlebar, children }: { titlebar: HTMLElement | null; children: ReactNode }): ReactNode {
  const [area, setArea] = useState<WindowControlsArea | null>(null)

  useIsomorphicLayoutEffect(() => {
    const win = titlebar?.ownerDocument.defaultView
    if (!titlebar || !win) return
    const overlay = (win.navigator as Navigator & { windowControlsOverlay?: EventTarget }).windowControlsOverlay
    const measure = () => {
      const { left, top, right, bottom, height } = titlebar.getBoundingClientRect()
      setArea((previous) => height === 0 ? null
        : previous?.left === left && previous.top === top && previous.right === right && previous.bottom === bottom
          ? previous : { left, top, right, bottom })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(titlebar)
    // Native geometry events also cover an x/y change with the same width and height.
    overlay?.addEventListener('geometrychange', measure)
    win.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      overlay?.removeEventListener('geometrychange', measure)
      win.removeEventListener('resize', measure)
    }
  }, [titlebar])

  return <WindowControlsAreaContext.Provider value={area}>{children}</WindowControlsAreaContext.Provider>
}
