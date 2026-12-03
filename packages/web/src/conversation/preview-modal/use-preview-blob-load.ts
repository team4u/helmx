/**
 * 产物 / 工作区文件预览弹窗共用的 Blob 加载与静默重校验 Hook（纯 .ts，Fast Refresh 安全）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FilePreviewLoadState } from '../use-file-preview.js'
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
  const [state, setState] = useState<FilePreviewLoadState>({ phase: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  const loadRef = useRef(load)
  loadRef.current = load
  const stateRef = useRef<FilePreviewLoadState>(state)
  stateRef.current = state

  const generationRef = useRef(0)
  const activeUrlRef = useRef<string | null>(null)
  const pendingUrlRef = useRef<string | null>(null)
  const loadedBytesRef = useRef<Uint8Array | null>(null)
  const loadedMimeRef = useRef<string>('')
  const revalidateControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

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
      URL.revokeObjectURL(prev)
    }
    activeUrlRef.current = currentBlobUrl
  }, [currentBlobUrl])

  useEffect(() => {
    const gen = ++generationRef.current
    let cancelled = false
    const controller = new AbortController()
    revalidateControllerRef.current?.abort()
    revalidateControllerRef.current = null
    loadedBytesRef.current = null
    loadedMimeRef.current = ''
    setRefreshing(false)
    setRefreshError(null)
    setState({ phase: 'loading' })

    void loadRef
      .current(controller.signal)
      .then((blob) => {
        if (!mountedRef.current || cancelled || generationRef.current !== gen) return
        const objectUrl = URL.createObjectURL(blob)
        if (pendingUrlRef.current !== null && pendingUrlRef.current !== activeUrlRef.current) {
          URL.revokeObjectURL(pendingUrlRef.current)
        }
        pendingUrlRef.current = objectUrl
        setState({ phase: 'loaded', blob, blobUrl: objectUrl })
      })
      .catch((err: unknown) => {
        if (mountedRef.current && !cancelled && generationRef.current === gen) {
          setState({ phase: 'error', message: err instanceof Error ? err.message : String(err) })
        }
      })

    return () => {
      cancelled = true
      controller.abort()
      revalidateControllerRef.current?.abort()
      revalidateControllerRef.current = null
      if (pendingUrlRef.current !== null && pendingUrlRef.current !== activeUrlRef.current) {
        URL.revokeObjectURL(pendingUrlRef.current)
      }
      pendingUrlRef.current = null
      if (activeUrlRef.current !== null) {
        URL.revokeObjectURL(activeUrlRef.current)
        activeUrlRef.current = null
      }
    }
  }, [resetKey])

  const revalidate = useCallback(async (): Promise<PreviewRevalidateResult> => {
    if (!mountedRef.current) return { ok: false, changed: false, aborted: true }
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
        URL.revokeObjectURL(pendingUrlRef.current)
      }
      pendingUrlRef.current = nextUrl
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

/**
 * 按 `resetKey` 加载预览 Blob：每次切换目标先回到 loading，成功创建 ObjectURL，
 * 失败显式落 error（不编造空内容）；清理时标记 cancelled、abort 在途请求并回收 ObjectURL。
 * 加载函数经 ref 调用，调用方无需 useCallback 也不会因引用变化重新触发加载。
 */
export function usePreviewBlobLoad(resetKey: string, load: PreviewBlobLoader): FilePreviewLoadState {
  return useRefreshablePreviewBlobLoad(resetKey, load).state
}
