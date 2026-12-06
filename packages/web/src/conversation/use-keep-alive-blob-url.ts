/**
 * Shared keep-alive Blob ObjectURL loader hook (pure `.ts`, Fast Refresh safe).
 *
 * Built on `@helmx/ui`'s `useKeepAliveBoundary()` so inline media thumbnails
 * (timeline attachments, Markdown inline images/media, workbench artifact thumbs)
 * keep their loaded `blob:` URL alive across `<Activity mode="hidden"> -> <Activity mode="visible">`
 * switches without flashing placeholders or re-fetching, while deterministically
 * revoking the URL on `cacheKey` change, visible unmount, or enclosing boundary unmount.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from '@helmx/ui'

export interface KeepAliveBlobUrlOptions {
  /** Skip creating an ObjectURL when the resolved Blob is empty (0 bytes). */
  readonly rejectEmpty?: boolean
}

export interface KeepAliveBlobUrlState {
  readonly url: string | null
  readonly mime: string
  readonly loading: boolean
  readonly error: string | null
}

function canUseObjectUrl(): boolean {
  return (
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    typeof URL.revokeObjectURL === 'function'
  )
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export function useKeepAliveBlobUrl(
  cacheKey: string,
  load: (signal: AbortSignal) => Promise<Blob>,
  options?: KeepAliveBlobUrlOptions,
): KeepAliveBlobUrlState {
  const boundary = useKeepAliveBoundary()
  const [state, setState] = useState<KeepAliveBlobUrlState>({
    url: null,
    mime: '',
    loading: true,
    error: null,
  })

  const loadRef = useRef(load)
  loadRef.current = load
  const rejectEmptyRef = useRef(options?.rejectEmpty === true)
  rejectEmptyRef.current = options?.rejectEmpty === true
  const stateRef = useRef(state)
  stateRef.current = state

  const generationRef = useRef(0)
  const activeUrlRef = useRef<string | null>(null)
  const loadedKeyRef = useRef<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const registrationRef = useRef<{
    boundary: KeepAliveBoundaryHandle
    unregister: () => void
    touch: () => void
  } | null>(null)

  const unregisterKeepAlive = useCallback((): void => {
    const reg = registrationRef.current
    registrationRef.current = null
    reg?.unregister()
  }, [])

  const dispose = useCallback((): void => {
    generationRef.current += 1
    controllerRef.current?.abort()
    controllerRef.current = null
    if (activeUrlRef.current !== null) {
      revokeObjectUrlSafely(activeUrlRef.current)
      activeUrlRef.current = null
    }
    loadedKeyRef.current = null
  }, [])

  const registerOrTouchKeepAlive = useCallback(
    (targetBoundary: KeepAliveBoundaryHandle | null): void => {
      if (targetBoundary === null) {
        unregisterKeepAlive()
        return
      }
      const existing = registrationRef.current
      if (existing !== null && existing.boundary === targetBoundary) {
        existing.touch()
        return
      }
      existing?.unregister()
      const reg = targetBoundary.registerCleanup(() => {
        registrationRef.current = null
        dispose()
      })
      registrationRef.current = {
        boundary: targetBoundary,
        unregister: reg.unregister,
        touch: reg.touch,
      }
    },
    [dispose, unregisterKeepAlive],
  )

  useEffect(() => {
    if (!canUseObjectUrl()) {
      setState((prev) =>
        prev.url === null && !prev.loading && prev.error === null
          ? prev
          : { url: null, mime: '', loading: false, error: null },
      )
      return
    }

    registerOrTouchKeepAlive(boundary)

    if (
      loadedKeyRef.current === cacheKey &&
      activeUrlRef.current !== null &&
      stateRef.current.url === activeUrlRef.current &&
      !stateRef.current.loading
    ) {
      return () => {
        if (boundary !== null && boundary.isHidden()) {
          return
        }
        unregisterKeepAlive()
        dispose()
      }
    }

    // Revoke any stale URL from a previous cacheKey (e.g. cacheKey changed while hidden).
    if (activeUrlRef.current !== null) {
      dispose()
    }

    const gen = ++generationRef.current
    let cancelled = false
    const controller = new AbortController()
    controllerRef.current = controller
    loadedKeyRef.current = null
    setState({ url: null, mime: '', loading: true, error: null })

    void loadRef
      .current(controller.signal)
      .then((blob) => {
        if (cancelled || controller.signal.aborted || generationRef.current !== gen) return
        if (controllerRef.current === controller) {
          controllerRef.current = null
        }
        if (!blob || (rejectEmptyRef.current && blob.size === 0)) {
          setState({ url: null, mime: '', loading: false, error: null })
          return
        }
        const objectUrl = URL.createObjectURL(blob)
        activeUrlRef.current = objectUrl
        loadedKeyRef.current = cacheKey
        setState({
          url: objectUrl,
          mime: (blob.type || '').toLowerCase(),
          loading: false,
          error: null,
        })
      })
      .catch((err: unknown) => {
        if (controllerRef.current === controller) {
          controllerRef.current = null
        }
        if (cancelled || controller.signal.aborted || generationRef.current !== gen) return
        setState({
          url: null,
          mime: '',
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        })
      })

    return () => {
      cancelled = true
      controller.abort()
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
      if (boundary !== null && boundary.isHidden()) {
        if (loadedKeyRef.current === cacheKey && activeUrlRef.current !== null) {
          return
        }
        loadedKeyRef.current = null
        return
      }
      unregisterKeepAlive()
      dispose()
    }
  }, [cacheKey, boundary, dispose, registerOrTouchKeepAlive, unregisterKeepAlive])

  return state
}
