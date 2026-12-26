import { useEffect, type RefObject } from 'react'

/** Subscribe only while the host surface and page are visible. React Activity
 * disconnects effects on hide, including those of nested keep-alive panels.
 * Use a stable callback keyed by the resource. Each wake starts a fresh scope. */
export function useVisibleSubscription({ active, subscribe, targetRef }: {
  /** Also stop offscreen. The target must stay mounted while active. */
  targetRef?: RefObject<Element | null>
  active: boolean
  subscribe: (signal: AbortSignal) => void
}): void {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return
    let subscription: AbortController | undefined
    let observer: IntersectionObserver | undefined
    const stop = () => {
      subscription?.abort()
      subscription = undefined
    }
    const start = () => {
      if (!subscription) {
        subscription = new AbortController()
        subscribe(subscription.signal)
      }
    }
    const hide = () => {
      observer?.disconnect()
      observer = undefined
      stop()
    }
    const sync = () => {
      if (document.hidden) return hide()
      if (!targetRef || typeof IntersectionObserver !== 'function') return start()
      if (observer || !targetRef.current) return
      const current = new IntersectionObserver(entries => {
        if (current !== observer || document.hidden) return
        // Even a brief exit must revoke the previous subscription before re-entry.
        for (const entry of entries) {
          if (entry.isIntersecting) start()
          else stop()
        }
      })
      observer = current
      observer.observe(targetRef.current)
    }
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', sync)
    sync()
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', sync)
      hide()
    }
  }, [active, subscribe, targetRef])
}
