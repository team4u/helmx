/**
 * Shared keep-alive Blob ObjectURL loader hook (pure `.ts`, Fast Refresh safe).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '../lib/error-text.js'
import { revokeObjectUrlSafely, useKeepAliveCleanup } from './preview-modal/use-blob-resource.js'

export interface KeepAliveBlobUrlOptions {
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

const EMPTY_STATE: KeepAliveBlobUrlState = { url: null, mime: '', loading: false, error: null }

export function useKeepAliveBlobUrl(
  cacheKey: string,
  load: (signal: AbortSignal) => Promise<Blob>,
  options?: KeepAliveBlobUrlOptions,
): KeepAliveBlobUrlState {
  const [state, setState] = useState<KeepAliveBlobUrlState>({ url: null, mime: '', loading: true, error: null })
  const loadRef = useRef(load)
  loadRef.current = load
  const rejectEmptyRef = useRef(options?.rejectEmpty === true)
  rejectEmptyRef.current = options?.rejectEmpty === true
  const stateRef = useRef(state)
  stateRef.current = state

  const genRef = useRef(0)
  const activeUrlRef = useRef<string | null>(null)
  const loadedKeyRef = useRef<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)

  const dispose = useCallback((): void => {
    genRef.current += 1
    controllerRef.current?.abort()
    controllerRef.current = null
    revokeObjectUrlSafely(activeUrlRef.current)
    activeUrlRef.current = null
    loadedKeyRef.current = null
  }, [])

  const { boundary, registerOrTouch, unregister } = useKeepAliveCleanup(dispose)

  useEffect(() => {
    if (!canUseObjectUrl()) {
      setState((prev) => (prev.url === null && !prev.loading && prev.error === null ? prev : EMPTY_STATE))
      return
    }

    registerOrTouch(boundary)

    if (
      loadedKeyRef.current === cacheKey &&
      activeUrlRef.current !== null &&
      stateRef.current.url === activeUrlRef.current &&
      !stateRef.current.loading
    ) {
      return () => {
        if (boundary?.isHidden()) return
        unregister()
        dispose()
      }
    }

    if (activeUrlRef.current !== null) dispose()

    const gen = ++genRef.current
    let cancelled = false
    const controller = new AbortController()
    controllerRef.current = controller
    loadedKeyRef.current = null
    setState({ url: null, mime: '', loading: true, error: null })

    const isStale = () => cancelled || controller.signal.aborted || genRef.current !== gen

    void loadRef
      .current(controller.signal)
      .then((blob) => {
        if (isStale()) return
        if (controllerRef.current === controller) controllerRef.current = null
        if (!blob || (rejectEmptyRef.current && blob.size === 0)) {
          setState(EMPTY_STATE)
          return
        }
        const url = URL.createObjectURL(blob)
        activeUrlRef.current = url
        loadedKeyRef.current = cacheKey
        setState({ url, mime: (blob.type || '').toLowerCase(), loading: false, error: null })
      })
      .catch((err: unknown) => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (!isStale()) setState({ url: null, mime: '', loading: false, error: errorText(err) })
      })

    return () => {
      cancelled = true
      controller.abort()
      if (controllerRef.current === controller) controllerRef.current = null
      if (boundary?.isHidden()) {
        if (loadedKeyRef.current !== cacheKey || activeUrlRef.current === null) loadedKeyRef.current = null
        return
      }
      unregister()
      dispose()
    }
  }, [cacheKey, boundary, dispose, registerOrTouch, unregister])

  return state
}
