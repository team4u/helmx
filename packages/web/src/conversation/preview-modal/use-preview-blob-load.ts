/**
 * 产物 / 工作区文件预览弹窗共用的 Blob 加载与静默重校验 Hook（纯 .ts，Fast Refresh 安全）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from '@helmx/ui'
import type { FilePreviewLoadState } from '../use-file-preview.js'
import { areBlobBytesEqual, readBlobBytes } from './workspace-refresh-model.js'

function revokeUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export type PreviewBlobLoader = (signal: AbortSignal) => Promise<Blob>

export interface PreviewRevalidateResult {
  readonly ok: boolean
  readonly changed: boolean
  readonly aborted?: boolean
  readonly error?: string
}

export interface RefreshablePreviewBlobState {
  readonly state: FilePreviewLoadState
  /** True while a manual or automatic in-place revalidation request is running. */
  readonly refreshing: boolean
  /** Error text from the latest failed revalidation while keeping prior loaded content visible. */
  readonly refreshError: string | null
  /** Trigger silent in-place revalidation (or full retry if currently in `error` phase). */
  readonly revalidate: () => Promise<PreviewRevalidateResult>
}

/**
 * 支持静默就地重校验（Stale-While-Revalidate）的预览 Blob 加载 Hook：
 * - `resetKey` 变化时进入 `loading`、abort 在途请求并立即回收旧 ObjectURL；
 * - 调用 `revalidate()` 时保留当前已加载内容不闪屏；新旧字节与 MIME 完全一致时直接短路，
 *   不创建新 ObjectURL、不触发 React 重渲染；内容有变更时才原子切换并在新渲染提交后回收旧 URL；
 * - 后台重校验失败不覆盖已有内容，仅记录 `refreshError` 供调用方非侵入提示。
 */
export function useRefreshablePreviewBlobLoad(
  resetKey: string,
  load: PreviewBlobLoader,
): RefreshablePreviewBlobState {
  const boundary = useKeepAliveBoundary()
  const boundaryRef = useRef(boundary)
  boundaryRef.current = boundary

  const [state, setState] = useState<FilePreviewLoadState>({ phase: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  const loadRef = useRef(load)
  loadRef.current = load
  const stateRef = useRef<FilePreviewLoadState>(state)
  stateRef.current = state
  const resetKeyRef = useRef(resetKey)
  resetKeyRef.current = resetKey

  const generationRef = useRef(0)
  const activeUrlRef = useRef<string | null>(null)
  const pendingUrlRef = useRef<string | null>(null)
  const loadedResetKeyRef = useRef<string | null>(null)
  const loadedBytesRef = useRef<Uint8Array | null>(null)
  const loadedMimeRef = useRef<string>('')
  const loadControllerRef = useRef<AbortController | null>(null)
  const revalidateControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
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

  const disposeResources = useCallback((): void => {
    generationRef.current += 1
    loadControllerRef.current?.abort()
    loadControllerRef.current = null
    revalidateControllerRef.current?.abort()
    revalidateControllerRef.current = null
    if (pendingUrlRef.current !== null && pendingUrlRef.current !== activeUrlRef.current) {
      revokeUrlSafely(pendingUrlRef.current)
    }
    pendingUrlRef.current = null
    if (activeUrlRef.current !== null) {
      revokeUrlSafely(activeUrlRef.current)
      activeUrlRef.current = null
    }
    loadedResetKeyRef.current = null
    loadedBytesRef.current = null
    loadedMimeRef.current = ''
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
        disposeResources()
      })
      registrationRef.current = {
        boundary: targetBoundary,
        unregister: reg.unregister,
        touch: reg.touch,
      }
    },
    [disposeResources, unregisterKeepAlive],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Revoke replaced ObjectURL only after React commits the updated blobUrl so media elements never flash broken.
  const currentBlobUrl = state.phase === 'loaded' ? state.blobUrl : null
  useEffect(() => {
    if (pendingUrlRef.current === currentBlobUrl) {
      pendingUrlRef.current = null
    }
    const prev = activeUrlRef.current
    if (prev !== null && prev !== currentBlobUrl) {
      revokeUrlSafely(prev)
    }
    activeUrlRef.current = currentBlobUrl
  }, [currentBlobUrl])

  useEffect(() => {
    registerOrTouchKeepAlive(boundary)

    if (
      loadedResetKeyRef.current === resetKey &&
      activeUrlRef.current !== null &&
      stateRef.current.phase === 'loaded'
    ) {
      setRefreshing(false)
      return () => {
        revalidateControllerRef.current?.abort()
        revalidateControllerRef.current = null
        if (boundary !== null && boundary.isHidden()) {
          return
        }
        unregisterKeepAlive()
        disposeResources()
      }
    }

    // Revoke any stale URL from a previous resetKey (e.g. resetKey changed while hidden).
    if (activeUrlRef.current !== null || pendingUrlRef.current !== null) {
      disposeResources()
    }

    const gen = ++generationRef.current
    let cancelled = false
    const controller = new AbortController()
    loadControllerRef.current = controller
    revalidateControllerRef.current?.abort()
    revalidateControllerRef.current = null
    loadedResetKeyRef.current = null
    loadedBytesRef.current = null
    loadedMimeRef.current = ''
    setRefreshing(false)
    setRefreshError(null)
    setState({ phase: 'loading' })

    void loadRef
      .current(controller.signal)
      .then((blob) => {
        if (!mountedRef.current || cancelled || generationRef.current !== gen) return
        if (loadControllerRef.current === controller) {
          loadControllerRef.current = null
        }
        const objectUrl = URL.createObjectURL(blob)
        if (pendingUrlRef.current !== null && pendingUrlRef.current !== activeUrlRef.current) {
          revokeUrlSafely(pendingUrlRef.current)
        }
        pendingUrlRef.current = objectUrl
        loadedResetKeyRef.current = resetKey
        setState({ phase: 'loaded', blob, blobUrl: objectUrl })
      })
      .catch((err: unknown) => {
        if (loadControllerRef.current === controller) {
          loadControllerRef.current = null
        }
        if (mountedRef.current && !cancelled && generationRef.current === gen) {
          setState({ phase: 'error', message: err instanceof Error ? err.message : String(err) })
        }
      })

    return () => {
      cancelled = true
      controller.abort()
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null
      }
      revalidateControllerRef.current?.abort()
      revalidateControllerRef.current = null

      const hasLoadedForKey =
        loadedResetKeyRef.current === resetKey &&
        (activeUrlRef.current !== null || pendingUrlRef.current !== null)

      if (boundary !== null && boundary.isHidden()) {
        if (hasLoadedForKey) {
          // Keep loaded preview ObjectURL & boundary cleanup registration alive across `<Activity mode="hidden">`.
          return
        }
        // Load was still in-flight when hidden: keep `loadedResetKeyRef` unset so waking reloads cleanly.
        loadedResetKeyRef.current = null
        return
      }

      unregisterKeepAlive()
      disposeResources()
    }
  }, [resetKey, boundary, disposeResources, registerOrTouchKeepAlive, unregisterKeepAlive])

  const revalidate = useCallback(async (): Promise<PreviewRevalidateResult> => {
    if (!mountedRef.current || boundaryRef.current?.isHidden() === true) {
      return { ok: false, changed: false, aborted: true }
    }
    const current = stateRef.current
    if (current.phase === 'loading') {
      return { ok: false, changed: false, aborted: true }
    }

    const gen = generationRef.current
    revalidateControllerRef.current?.abort()
    const controller = new AbortController()
    revalidateControllerRef.current = controller

    const recoveringFromError = current.phase === 'error'
    const prevBlob = current.phase === 'loaded' ? current.blob : undefined
    setRefreshing(true)
    if (recoveringFromError) {
      setState({ phase: 'loading' })
    }

    try {
      const nextBlob = await loadRef.current(controller.signal)
      if (!mountedRef.current || controller.signal.aborted || generationRef.current !== gen) {
        return { ok: false, changed: false, aborted: true }
      }
      const nextBytes = await readBlobBytes(nextBlob)
      if (!mountedRef.current || controller.signal.aborted || generationRef.current !== gen) {
        return { ok: false, changed: false, aborted: true }
      }

      if (!recoveringFromError && prevBlob !== undefined) {
        const prevMime = loadedBytesRef.current !== null ? loadedMimeRef.current : prevBlob.type
        const prevBytes = loadedBytesRef.current ?? (await readBlobBytes(prevBlob))
        if (!mountedRef.current || controller.signal.aborted || generationRef.current !== gen) {
          return { ok: false, changed: false, aborted: true }
        }
        loadedBytesRef.current = prevBytes
        loadedMimeRef.current = prevMime
        if (nextBlob.type === prevMime && areBlobBytesEqual(prevBytes, nextBytes)) {
          setRefreshError((prev) => (prev === null ? prev : null))
          return { ok: true, changed: false }
        }
      }

      const nextUrl = URL.createObjectURL(nextBlob)
      if (pendingUrlRef.current !== null && pendingUrlRef.current !== activeUrlRef.current) {
        revokeUrlSafely(pendingUrlRef.current)
      }
      pendingUrlRef.current = nextUrl
      loadedResetKeyRef.current = resetKeyRef.current
      loadedBytesRef.current = nextBytes
      loadedMimeRef.current = nextBlob.type
      setRefreshError((prev) => (prev === null ? prev : null))
      setState({ phase: 'loaded', blob: nextBlob, blobUrl: nextUrl })
      return { ok: true, changed: true }
    } catch (err: unknown) {
      if (!mountedRef.current || controller.signal.aborted || generationRef.current !== gen) {
        return { ok: false, changed: false, aborted: true }
      }
      const message = err instanceof Error ? err.message : String(err)
      if (recoveringFromError) {
        setState({ phase: 'error', message })
      } else {
        setRefreshError(message)
      }
      return { ok: false, changed: false, error: message }
    } finally {
      if (revalidateControllerRef.current === controller) {
        revalidateControllerRef.current = null
        if (mountedRef.current && generationRef.current === gen) {
          setRefreshing(false)
        }
      }
    }
  }, [])

  return { state, refreshing, refreshError, revalidate }
}
