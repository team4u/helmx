/**
 * 产物 / 工作区文件预览弹窗共用的 Blob 加载与静默重校验 Hook（纯 .ts，Fast Refresh 安全）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '../../lib/error-text.js'
import type { FilePreviewLoadState } from '../use-file-preview.js'
import { revokeObjectUrlSafely, useKeepAliveCleanup } from './use-blob-resource.js'
import { areBlobBytesEqual, readBlobBytes } from './workspace-refresh-model.js'

export type PreviewBlobLoader = (signal: AbortSignal) => Promise<Blob>

export interface PreviewRevalidateResult {
  readonly ok: boolean
  readonly changed: boolean
  readonly aborted?: boolean
  readonly error?: string
}

export interface RefreshablePreviewBlobState {
  readonly state: FilePreviewLoadState
  readonly refreshing: boolean
  readonly refreshError: string | null
  readonly revalidate: () => Promise<PreviewRevalidateResult>
}

export function useRefreshablePreviewBlobLoad(
  resetKey: string,
  load: PreviewBlobLoader,
): RefreshablePreviewBlobState {
  const [state, setState] = useState<FilePreviewLoadState>({ phase: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  const loadRef = useRef(load)
  loadRef.current = load
  const stateRef = useRef(state)
  stateRef.current = state
  const resetKeyRef = useRef(resetKey)
  resetKeyRef.current = resetKey

  const genRef = useRef(0)
  const activeUrlRef = useRef<string | null>(null)
  const pendingUrlRef = useRef<string | null>(null)
  const loadedKeyRef = useRef<string | null>(null)
  const loadedBytesRef = useRef<Uint8Array | null>(null)
  const loadedMimeRef = useRef('')
  const loadCtrlRef = useRef<AbortController | null>(null)
  const revalCtrlRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const abortController = (ref: { current: AbortController | null }): void => {
    ref.current?.abort()
    ref.current = null
  }

  const stagePendingUrl = (blob: Blob): string => {
    const url = URL.createObjectURL(blob)
    if (pendingUrlRef.current !== null && pendingUrlRef.current !== activeUrlRef.current) {
      revokeObjectUrlSafely(pendingUrlRef.current)
    }
    pendingUrlRef.current = url
    return url
  }

  const disposeResources = useCallback((): void => {
    genRef.current += 1
    abortController(loadCtrlRef)
    abortController(revalCtrlRef)
    if (pendingUrlRef.current !== activeUrlRef.current) revokeObjectUrlSafely(pendingUrlRef.current)
    pendingUrlRef.current = null
    revokeObjectUrlSafely(activeUrlRef.current)
    activeUrlRef.current = null
    loadedKeyRef.current = null
    loadedBytesRef.current = null
    loadedMimeRef.current = ''
  }, [])

  const { boundary, registerOrTouch, unregister } = useKeepAliveCleanup(disposeResources)
  const boundaryRef = useRef(boundary)
  boundaryRef.current = boundary

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const currentBlobUrl = state.phase === 'loaded' ? state.blobUrl : null
  useEffect(() => {
    if (pendingUrlRef.current === currentBlobUrl) pendingUrlRef.current = null
    if (activeUrlRef.current !== currentBlobUrl) revokeObjectUrlSafely(activeUrlRef.current)
    activeUrlRef.current = currentBlobUrl
  }, [currentBlobUrl])

  useEffect(() => {
    registerOrTouch(boundary)

    if (loadedKeyRef.current === resetKey && activeUrlRef.current !== null && stateRef.current.phase === 'loaded') {
      setRefreshing(false)
      return () => {
        abortController(revalCtrlRef)
        if (boundary?.isHidden()) return
        unregister()
        disposeResources()
      }
    }

    if (activeUrlRef.current !== null || pendingUrlRef.current !== null) disposeResources()

    const gen = ++genRef.current
    let cancelled = false
    const controller = new AbortController()
    loadCtrlRef.current = controller
    abortController(revalCtrlRef)
    loadedKeyRef.current = null
    loadedBytesRef.current = null
    loadedMimeRef.current = ''
    setRefreshing(false)
    setRefreshError(null)
    setState({ phase: 'loading' })

    const isStale = () => !mountedRef.current || cancelled || genRef.current !== gen

    void loadRef
      .current(controller.signal)
      .then((blob) => {
        if (isStale()) return
        if (loadCtrlRef.current === controller) loadCtrlRef.current = null
        const blobUrl = stagePendingUrl(blob)
        loadedKeyRef.current = resetKey
        setState({ phase: 'loaded', blob, blobUrl })
      })
      .catch((err: unknown) => {
        if (loadCtrlRef.current === controller) loadCtrlRef.current = null
        if (!isStale()) setState({ phase: 'error', message: errorText(err) })
      })

    return () => {
      cancelled = true
      controller.abort()
      if (loadCtrlRef.current === controller) loadCtrlRef.current = null
      abortController(revalCtrlRef)

      const hasLoaded = loadedKeyRef.current === resetKey && (activeUrlRef.current !== null || pendingUrlRef.current !== null)
      if (boundary?.isHidden()) {
        if (!hasLoaded) loadedKeyRef.current = null
        return
      }
      unregister()
      disposeResources()
    }
  }, [resetKey, boundary, disposeResources, registerOrTouch, unregister])

  const revalidate = useCallback(async (): Promise<PreviewRevalidateResult> => {
    const current = stateRef.current
    if (!mountedRef.current || boundaryRef.current?.isHidden() === true || current.phase === 'loading') {
      return { ok: false, changed: false, aborted: true }
    }

    const gen = genRef.current
    abortController(revalCtrlRef)
    const controller = new AbortController()
    revalCtrlRef.current = controller
    const isAborted = () => !mountedRef.current || controller.signal.aborted || genRef.current !== gen

    const recoveringFromError = current.phase === 'error'
    const prevBlob = current.phase === 'loaded' ? current.blob : undefined
    setRefreshing(true)
    if (recoveringFromError) setState({ phase: 'loading' })

    try {
      const nextBlob = await loadRef.current(controller.signal)
      if (isAborted()) return { ok: false, changed: false, aborted: true }
      const nextBytes = await readBlobBytes(nextBlob)
      if (isAborted()) return { ok: false, changed: false, aborted: true }

      if (!recoveringFromError && prevBlob !== undefined) {
        const prevMime = loadedBytesRef.current !== null ? loadedMimeRef.current : prevBlob.type
        const prevBytes = loadedBytesRef.current ?? (await readBlobBytes(prevBlob))
        if (isAborted()) return { ok: false, changed: false, aborted: true }
        loadedBytesRef.current = prevBytes
        loadedMimeRef.current = prevMime
        if (nextBlob.type === prevMime && areBlobBytesEqual(prevBytes, nextBytes)) {
          setRefreshError((prev) => (prev === null ? prev : null))
          return { ok: true, changed: false }
        }
      }

      const blobUrl = stagePendingUrl(nextBlob)
      loadedKeyRef.current = resetKeyRef.current
      loadedBytesRef.current = nextBytes
      loadedMimeRef.current = nextBlob.type
      setRefreshError((prev) => (prev === null ? prev : null))
      setState({ phase: 'loaded', blob: nextBlob, blobUrl })
      return { ok: true, changed: true }
    } catch (err: unknown) {
      if (isAborted()) return { ok: false, changed: false, aborted: true }
      const message = errorText(err)
      if (recoveringFromError) setState({ phase: 'error', message })
      else setRefreshError(message)
      return { ok: false, changed: false, error: message }
    } finally {
      if (revalCtrlRef.current === controller) {
        revalCtrlRef.current = null
        if (mountedRef.current && genRef.current === gen) setRefreshing(false)
      }
    }
  }, [])

  return { state, refreshing, refreshError, revalidate }
}
