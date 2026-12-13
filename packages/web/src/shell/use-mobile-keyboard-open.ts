import { useEffect, useState } from 'react'
import { isVisualViewportKeyboardOpen } from './mobile-bottom-nav-model.js'

/**
 * Tracks whether a mobile software keyboard is likely open via `data-helmx-keyboard-open="true"`
 * or `visualViewport.height` shrink (> 120px).
 */
export function useMobileKeyboardOpen(enabled: boolean): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false)

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') {
      setKeyboardOpen(false)
      return
    }
    const check = () => {
      const root = document.documentElement
      if (root.getAttribute('data-helmx-keyboard-open') === 'true') {
        setKeyboardOpen(true)
        return
      }
      const vv = window.visualViewport
      if (isVisualViewportKeyboardOpen(window.innerHeight, vv?.height)) {
        setKeyboardOpen(true)
        return
      }
      setKeyboardOpen(false)
    }
    check()

    const vv = window.visualViewport
    vv?.addEventListener('resize', check)
    window.addEventListener('resize', check)
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => check())
        : null
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-helmx-keyboard-open'],
    })

    return () => {
      vv?.removeEventListener('resize', check)
      window.removeEventListener('resize', check)
      observer?.disconnect()
    }
  }, [enabled])

  return enabled && keyboardOpen
}
