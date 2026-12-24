import { useEffect } from 'react'

/** Subscribe only while the host surface and page are visible. React Activity
 * disconnects effects on hide, including those of nested keep-alive panels.
 * Use a stable callback keyed by the resource. Each wake starts a fresh scope. */
export function useVisibleSubscription({ active, subscribe }: {
  active: boolean
  subscribe: (signal: AbortSignal) => void
}): void {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return
    let subscription: AbortController | undefined
    const stop = () => {
      subscription?.abort()
      subscription = undefined
    }
    const sync = () => {
      if (document.hidden) stop()
      else if (!subscription) {
        subscription = new AbortController()
        subscribe(subscription.signal)
      }
    }
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('pagehide', stop)
    window.addEventListener('pageshow', sync)
    sync()
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('pageshow', sync)
      stop()
    }
  }, [active, subscribe])
}
