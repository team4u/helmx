import { useEffect, useState } from 'react'
import { isVisualViewportKeyboardOpen } from './mobile-bottom-nav-model.js'

export function useMobileKeyboardOpen(enabled: boolean): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false)

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') {
      setKeyboardOpen(false)
      return
    }
    const check = () =>
      setKeyboardOpen(
        document.documentElement.getAttribute('data-helmx-keyboard-open') === 'true' ||
          isVisualViewportKeyboardOpen(window.innerHeight, window.visualViewport?.height),
      )
    check()
    const vv = window.visualViewport
    vv?.addEventListener('resize', check)
    window.addEventListener('resize', check)
    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(check) : null
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-helmx-keyboard-open'] })
    return () => {
      vv?.removeEventListener('resize', check)
      window.removeEventListener('resize', check)
      observer?.disconnect()
    }
  }, [enabled])

  return enabled && keyboardOpen
}
