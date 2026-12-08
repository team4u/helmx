import { useCallback, useEffect, useRef, useState } from 'react'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from '@helmx/ui'
import { errorText } from '../../lib/error-text.js'

export function revokeObjectUrlSafely(url: string | null): void {
  if (url !== null && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export interface KeepAliveCleanupBinding {
  readonly boundary: KeepAliveBoundaryHandle | null
  readonly registerOrTouch: (target: KeepAliveBoundaryHandle | null) => void
  readonly unregister: () => void
}

/** Shared `<KeepAliveBoundary>` cleanup registration helper used by keep-alive blob loaders. */
export function useKeepAliveCleanup(onDispose: () => void): KeepAliveCleanupBinding {
  const boundary = useKeepAliveBoundary()
  const disposeRef = useRef(onDispose)
  disposeRef.current = onDispose
  const regRef = useRef<{ boundary: KeepAliveBoundaryHandle; unregister: () => void; touch: () => void } | null>(null)

  const unregister = useCallback((): void => {
    const reg = regRef.current
    regRef.current = null
    reg?.unregister()
  }, [])

  const registerOrTouch = useCallback(
    (target: KeepAliveBoundaryHandle | null): void => {
      if (target === null) {
        unregister()
        return
      }
      const existing = regRef.current
      if (existing !== null && existing.boundary === target) {
        existing.touch()
        return
      }
      existing?.unregister()
      const reg = target.registerCleanup(() => {
        regRef.current = null
        disposeRef.current()
      })
      regRef.current = { boundary: target, unregister: reg.unregister, touch: reg.touch }
    },
    [unregister],
  )

  return { boundary, registerOrTouch, unregister }
}

export type BlobResourceState =
  | { readonly status: 'idle' | 'loading' }
  | { readonly status: 'ready'; readonly blob: Blob; readonly objectUrl: string }
  | { readonly status: 'error'; readonly error: string }

export function useBlobResource(
  enabled: boolean,
  key: string,
  fetcher: (signal: AbortSignal) => Promise<Blob>,
): BlobResourceState {
  const [state, setState] = useState<BlobResourceState>({ status: 'idle' })
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  useEffect(() => {
    if (!enabled) {
      setState({ status: 'idle' })
      return
    }
    const controller = new AbortController()
    let activeUrl: string | null = null
    setState({ status: 'loading' })

    void fetcherRef.current(controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return
        activeUrl = URL.createObjectURL(blob)
        setState({ status: 'ready', blob, objectUrl: activeUrl })
      },
      (err: unknown) => {
        if (controller.signal.aborted) return
        setState({ status: 'error', error: errorText(err) })
      },
    )

    return () => {
      controller.abort()
      revokeObjectUrlSafely(activeUrl)
    }
  }, [enabled, key])

  return state
}
