/**
 * Unified preview blob/resource loaders, file-preview text/outline hooks,
 * workspace prefetch/opener, and artifact/workspace preview controllers.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type SyntheticEvent } from 'react'
import type { PublicArtifactMetadata } from '@helmx/protocol/browser'
import {
  findOutlineReadingIndex,
  getOutlineReadingLine,
  listenForOutlineScrollInput,
  useKeepAliveBoundary,
  useKeepAliveCleanup as useUiKeepAliveCleanup,
  type KeepAliveBoundaryHandle,
  type ModalWindowMode,
  type ZoomPanSize,
} from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ApiClientError, artifactsApi, conversationsApi, type WorkspaceFileFetchResult } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import type { RightStageTabMode } from '../lib/right-stage-model.js'
import { useConversationArtifacts, useConversationSummary, useStoreActions } from '../lib/store-context.js'
import type { HelmxStoreValue } from '../lib/types.js'
import { decodePreviewText, isMarkdown, looksLikeText, shouldDecodeText } from './artifact-preview-text.js'
import { detectLanguage } from './code-language.js'
import {
  buildMarkdownOutline,
  type MarkdownOutlineHeadingNode,
} from './outline-model.js'
import type { CodeLineRange } from './syntax-code-model.js'
import { isOutsideCwdPath } from './workspace-file-url.js'

// ── Shared ObjectURL & KeepAlive helpers ──────────────────────────────────────

export function revokeObjectUrlSafely(url: string | null): void {
  if (url !== null && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

const canCreateObjectUrl = (): boolean => typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
const canUseObjectUrl = (): boolean => canCreateObjectUrl() && typeof URL.revokeObjectURL === 'function'

export interface KeepAliveCleanupBinding {
  readonly boundary: KeepAliveBoundaryHandle | null
  readonly registerOrTouch: (target: KeepAliveBoundaryHandle | null) => void
  readonly unregister: () => void
}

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

  const registerOrTouch = useCallback((target: KeepAliveBoundaryHandle | null): void => {
    if (target === null) { unregister(); return }
    const existing = regRef.current
    if (existing !== null && existing.boundary === target) { existing.touch(); return }
    existing?.unregister()
    const reg = target.registerCleanup(() => { regRef.current = null; disposeRef.current() })
    regRef.current = { boundary: target, unregister: reg.unregister, touch: reg.touch }
  }, [unregister])

  return { boundary, registerOrTouch, unregister }
}

// ── Basic & Keep-Alive Blob Hooks ─────────────────────────────────────────────

export type BlobResourceState =
  | { readonly status: 'idle' | 'loading' }
  | { readonly status: 'ready'; readonly blob: Blob; readonly objectUrl: string }
  | { readonly status: 'error'; readonly error: string }

export function useBlobResource(enabled: boolean, key: string, fetcher: (signal: AbortSignal) => Promise<Blob>): BlobResourceState {
  const [state, setState] = useState<BlobResourceState>({ status: 'idle' })
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  useEffect(() => {
    if (!enabled) { setState({ status: 'idle' }); return }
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
        if (!controller.signal.aborted) setState({ status: 'error', error: errorText(err) })
      },
    )
    return () => { controller.abort(); revokeObjectUrlSafely(activeUrl) }
  }, [enabled, key])

  return state
}

export interface KeepAliveBlobUrlOptions { readonly rejectEmpty?: boolean }
export interface KeepAliveBlobUrlState {
  readonly url: string | null
  readonly mime: string
  readonly loading: boolean
  readonly error: string | null
}
const EMPTY_BLOB_URL_STATE: KeepAliveBlobUrlState = { url: null, mime: '', loading: false, error: null }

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
      setState((prev) => (prev.url === null && !prev.loading && prev.error === null ? prev : EMPTY_BLOB_URL_STATE))
      return
    }
    registerOrTouch(boundary)
    if (loadedKeyRef.current === cacheKey && activeUrlRef.current !== null && stateRef.current.url === activeUrlRef.current && !stateRef.current.loading) {
      return () => { if (!boundary?.isHidden()) { unregister(); dispose() } }
    }
    if (activeUrlRef.current !== null) dispose()

    const gen = ++genRef.current
    let cancelled = false
    const controller = new AbortController()
    controllerRef.current = controller
    loadedKeyRef.current = null
    setState({ url: null, mime: '', loading: true, error: null })
    const isStale = () => cancelled || controller.signal.aborted || genRef.current !== gen

    void loadRef.current(controller.signal).then(
      (blob) => {
        if (isStale()) return
        if (controllerRef.current === controller) controllerRef.current = null
        if (!blob || (rejectEmptyRef.current && blob.size === 0)) { setState(EMPTY_BLOB_URL_STATE); return }
        const url = URL.createObjectURL(blob)
        activeUrlRef.current = url
        loadedKeyRef.current = cacheKey
        setState({ url, mime: (blob.type || '').toLowerCase(), loading: false, error: null })
      },
      (err: unknown) => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (!isStale()) setState({ url: null, mime: '', loading: false, error: errorText(err) })
      },
    )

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

// ── Local File Image Preview URLs & Natural Size ──────────────────────────────

export interface ImagePreviewSourceItem { readonly key: string; readonly file?: File; readonly mimeType: string }
const EMPTY_PREVIEW_MAP: ReadonlyMap<string, string> = new Map()

export function useLocalFilePreviewUrls(items: ReadonlyArray<ImagePreviewSourceItem>): ReadonlyMap<string, string> {
  const cacheRef = useRef(new Map<string, { file: File; url: string }>())
  const [urlMap, setUrlMap] = useState<ReadonlyMap<string, string>>(EMPTY_PREVIEW_MAP)

  useEffect(() => {
    const cache = cacheRef.current
    if (!canCreateObjectUrl()) {
      for (const entry of cache.values()) revokeObjectUrlSafely(entry.url)
      cache.clear()
      setUrlMap((prev) => (prev.size === 0 ? prev : EMPTY_PREVIEW_MAP))
      return
    }
    const activeKeys = new Set<string>()
    let changed = false
    for (const item of items) {
      if (item.file === undefined || !item.mimeType.toLowerCase().startsWith('image/')) continue
      activeKeys.add(item.key)
      const prev = cache.get(item.key)
      if (prev !== undefined && prev.file === item.file) continue
      if (prev !== undefined) revokeObjectUrlSafely(prev.url)
      cache.set(item.key, { file: item.file, url: URL.createObjectURL(item.file) })
      changed = true
    }
    for (const [key, entry] of cache.entries()) {
      if (!activeKeys.has(key)) { revokeObjectUrlSafely(entry.url); cache.delete(key); changed = true }
    }
    if (!changed) return
    if (cache.size === 0) setUrlMap(EMPTY_PREVIEW_MAP)
    else setUrlMap(new Map(Array.from(cache.entries(), ([k, e]) => [k, e.url])))
  }, [items])

  useUiKeepAliveCleanup(() => {
    for (const entry of cacheRef.current.values()) revokeObjectUrlSafely(entry.url)
    cacheRef.current.clear()
  })

  return urlMap
}

export interface UseImageNaturalSizeResult {
  imgRef: RefObject<HTMLImageElement | null>
  naturalSize: ZoomPanSize | null
  onImageLoad: (event: SyntheticEvent<HTMLImageElement>) => void
}

const readNaturalSize = (el: HTMLImageElement | null): ZoomPanSize | null =>
  el !== null && el.naturalWidth > 0 && el.naturalHeight > 0 ? { width: el.naturalWidth, height: el.naturalHeight } : null

export function useImageNaturalSize(src: string | null): UseImageNaturalSizeResult {
  const imgRef = useRef<HTMLImageElement | null>(null)
  const [naturalSize, setNaturalSize] = useState<ZoomPanSize | null>(null)

  useEffect(() => {
    if (!src) { setNaturalSize(null); return }
    const el = imgRef.current
    setNaturalSize(el !== null && el.complete ? readNaturalSize(el) : null)
  }, [src])

  const onImageLoad = useCallback((event: SyntheticEvent<HTMLImageElement>): void => {
    const measured = readNaturalSize(event.currentTarget)
    if (measured !== null) {
      setNaturalSize((prev) => (prev !== null && prev.width === measured.width && prev.height === measured.height ? prev : measured))
    }
  }, [])

  return { imgRef, naturalSize, onImageLoad }
}

// ── Preview Kind, Refresh Model, & Prefetch Cache ─────────────────────────────

export interface FilePreviewKind {
  isImage: boolean; isAudio: boolean; isVideo: boolean; isPdf: boolean
  isTextLike: boolean; markdown: boolean; language: string
}

export function deriveFilePreviewKind(name: string | undefined, mime: string): FilePreviewKind {
  const isImage = mime.startsWith('image/')
  const isAudio = mime.startsWith('audio/')
  const isVideo = mime.startsWith('video/')
  const isPdf = mime === 'application/pdf'
  const markdown = isMarkdown(name, mime)
  const isTextLike = !isImage && !isAudio && !isVideo && !isPdf && (looksLikeText(mime) || markdown || shouldDecodeText({ name }, mime))
  return { isImage, isAudio, isVideo, isPdf, isTextLike, markdown, language: markdown ? 'markdown' : detectLanguage(name, mime) }
}

export const DEFAULT_WORKSPACE_FOCUS_REFRESH_COOLDOWN_MS = 1_000
export interface WorkspaceConversationWatchSnapshot { readonly id?: number; readonly status?: string; readonly completionSeq?: number }

export function hasWorkspaceConversationSettled(prev: WorkspaceConversationWatchSnapshot, next: WorkspaceConversationWatchSnapshot): boolean {
  if (prev.id === undefined || next.id === undefined || prev.id !== next.id) return false
  if (prev.completionSeq !== undefined && next.completionSeq !== undefined && next.completionSeq > prev.completionSeq) return true
  return prev.status === 'working' && next.status !== undefined && next.status !== 'working'
}

export const shouldTriggerFocusRevalidate = (
  lastAttemptAtMs: number, nowMs: number, cooldownMs = DEFAULT_WORKSPACE_FOCUS_REFRESH_COOLDOWN_MS,
): boolean => lastAttemptAtMs <= 0 || nowMs - lastAttemptAtMs >= cooldownMs

export function areBlobBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

export async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await (typeof blob.arrayBuffer === 'function' ? blob.arrayBuffer() : new Response(blob).arrayBuffer()))
}

const prefetchCache = new Map<string, { readonly result: WorkspaceFileFetchResult; readonly expiresAt: number }>()

export function primeWorkspaceFilePrefetch(conversationId: number, path: string, result: WorkspaceFileFetchResult, now = Date.now()): void {
  for (const [k, e] of prefetchCache) if (e.expiresAt <= now) prefetchCache.delete(k)
  const key = `${conversationId}:${path}`
  prefetchCache.delete(key)
  if (prefetchCache.size >= 8) {
    const oldest = prefetchCache.keys().next().value
    if (oldest !== undefined) prefetchCache.delete(oldest)
  }
  prefetchCache.set(key, { result, expiresAt: now + 5_000 })
}

export function consumeWorkspaceFilePrefetch(conversationId: number, path: string, now = Date.now()): WorkspaceFileFetchResult | undefined {
  const key = `${conversationId}:${path}`
  const entry = prefetchCache.get(key)
  if (entry === undefined) return undefined
  prefetchCache.delete(key)
  return entry.expiresAt <= now ? undefined : entry.result
}

export const clearWorkspaceFilePrefetch = (): void => { prefetchCache.clear() }

// ── Refreshable Preview Blob Load & Text/Outline Sync ─────────────────────────

export type FilePreviewLoadState =
  | { phase: 'loading' }
  | { phase: 'loaded'; blob: Blob; blobUrl: string }
  | { phase: 'error'; message: string }

export type FilePreviewTextState = 'idle' | 'decoding' | 'exceeded' | 'binary'
export type PreviewBlobLoader = (signal: AbortSignal) => Promise<Blob>
export interface PreviewRevalidateResult { readonly ok: boolean; readonly changed: boolean; readonly aborted?: boolean; readonly error?: string }
export interface RefreshablePreviewBlobState {
  readonly state: FilePreviewLoadState
  readonly refreshing: boolean
  readonly refreshError: string | null
  readonly revalidate: () => Promise<PreviewRevalidateResult>
}

export function useRefreshablePreviewBlobLoad(resetKey: string, load: PreviewBlobLoader): RefreshablePreviewBlobState {
  const [state, setState] = useState<FilePreviewLoadState>({ phase: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  const loadRef = useRef(load); loadRef.current = load
  const stateRef = useRef(state); stateRef.current = state
  const resetKeyRef = useRef(resetKey); resetKeyRef.current = resetKey
  const genRef = useRef(0)
  const activeUrlRef = useRef<string | null>(null)
  const pendingUrlRef = useRef<string | null>(null)
  const loadedKeyRef = useRef<string | null>(null)
  const loadedBytesRef = useRef<Uint8Array | null>(null)
  const loadedMimeRef = useRef('')
  const loadCtrlRef = useRef<AbortController | null>(null)
  const revalCtrlRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const abortCtrl = (ref: { current: AbortController | null }): void => { ref.current?.abort(); ref.current = null }
  const stagePendingUrl = (blob: Blob): string => {
    const url = URL.createObjectURL(blob)
    if (pendingUrlRef.current !== null && pendingUrlRef.current !== activeUrlRef.current) revokeObjectUrlSafely(pendingUrlRef.current)
    pendingUrlRef.current = url
    return url
  }
  const disposeResources = useCallback((): void => {
    genRef.current += 1
    abortCtrl(loadCtrlRef); abortCtrl(revalCtrlRef)
    if (pendingUrlRef.current !== activeUrlRef.current) revokeObjectUrlSafely(pendingUrlRef.current)
    pendingUrlRef.current = null
    revokeObjectUrlSafely(activeUrlRef.current)
    activeUrlRef.current = null
    loadedKeyRef.current = null
    loadedBytesRef.current = null
    loadedMimeRef.current = ''
  }, [])

  const { boundary, registerOrTouch, unregister } = useKeepAliveCleanup(disposeResources)
  const boundaryRef = useRef(boundary); boundaryRef.current = boundary

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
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
        abortCtrl(revalCtrlRef)
        if (!boundary?.isHidden()) { unregister(); disposeResources() }
      }
    }
    if (activeUrlRef.current !== null || pendingUrlRef.current !== null) disposeResources()

    const gen = ++genRef.current
    let cancelled = false
    const controller = new AbortController()
    loadCtrlRef.current = controller
    abortCtrl(revalCtrlRef)
    loadedKeyRef.current = null; loadedBytesRef.current = null; loadedMimeRef.current = ''
    setRefreshing(false); setRefreshError(null); setState({ phase: 'loading' })
    const isStale = () => !mountedRef.current || cancelled || genRef.current !== gen

    void loadRef.current(controller.signal).then(
      (blob) => {
        if (isStale()) return
        if (loadCtrlRef.current === controller) loadCtrlRef.current = null
        const blobUrl = stagePendingUrl(blob)
        loadedKeyRef.current = resetKey
        setState({ phase: 'loaded', blob, blobUrl })
      },
      (err: unknown) => {
        if (loadCtrlRef.current === controller) loadCtrlRef.current = null
        if (!isStale()) setState({ phase: 'error', message: errorText(err) })
      },
    )

    return () => {
      cancelled = true
      controller.abort()
      if (loadCtrlRef.current === controller) loadCtrlRef.current = null
      abortCtrl(revalCtrlRef)
      const hasLoaded = loadedKeyRef.current === resetKey && (activeUrlRef.current !== null || pendingUrlRef.current !== null)
      if (boundary?.isHidden()) { if (!hasLoaded) loadedKeyRef.current = null; return }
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
    abortCtrl(revalCtrlRef)
    const controller = new AbortController()
    revalCtrlRef.current = controller
    const isAborted = () => !mountedRef.current || controller.signal.aborted || genRef.current !== gen
    const recovering = current.phase === 'error'
    const prevBlob = current.phase === 'loaded' ? current.blob : undefined
    setRefreshing(true)
    if (recovering) setState({ phase: 'loading' })
    try {
      const nextBlob = await loadRef.current(controller.signal)
      if (isAborted()) return { ok: false, changed: false, aborted: true }
      const nextBytes = await readBlobBytes(nextBlob)
      if (isAborted()) return { ok: false, changed: false, aborted: true }
      if (!recovering && prevBlob !== undefined) {
        const prevMime = loadedBytesRef.current !== null ? loadedMimeRef.current : prevBlob.type
        const prevBytes = loadedBytesRef.current ?? (await readBlobBytes(prevBlob))
        if (isAborted()) return { ok: false, changed: false, aborted: true }
        loadedBytesRef.current = prevBytes; loadedMimeRef.current = prevMime
        if (nextBlob.type === prevMime && areBlobBytesEqual(prevBytes, nextBytes)) {
          setRefreshError((p) => (p === null ? p : null))
          return { ok: true, changed: false }
        }
      }
      const blobUrl = stagePendingUrl(nextBlob)
      loadedKeyRef.current = resetKeyRef.current
      loadedBytesRef.current = nextBytes; loadedMimeRef.current = nextBlob.type
      setRefreshError((p) => (p === null ? p : null))
      setState({ phase: 'loaded', blob: nextBlob, blobUrl })
      return { ok: true, changed: true }
    } catch (err: unknown) {
      if (isAborted()) return { ok: false, changed: false, aborted: true }
      const message = errorText(err)
      if (recovering) setState({ phase: 'error', message })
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

export function useFilePreviewText(
  loadedBlob: Blob | undefined,
  meta: { name?: string } | undefined,
  mime: string,
  resetKey?: string,
): { text: string | null; textState: FilePreviewTextState } {
  const [text, setText] = useState<string | null>(null)
  const [textState, setTextState] = useState<FilePreviewTextState>('idle')
  const textRef = useRef<string | null>(null); textRef.current = text
  const prevResetKeyRef = useRef<string | undefined>(resetKey)
  const wantDecode = loadedBlob !== undefined && shouldDecodeText(meta, mime)

  useEffect(() => {
    const sameTargetRefresh = resetKey !== undefined && prevResetKeyRef.current === resetKey && textRef.current !== null
    prevResetKeyRef.current = resetKey
    if (loadedBlob === undefined) { setText(null); setTextState('idle'); return }
    if (!wantDecode) { setText(null); setTextState('binary'); return }
    let cancelled = false
    if (!sameTargetRefresh) { setText(null); setTextState('decoding') }
    void decodePreviewText(loadedBlob).then(
      (value) => {
        if (cancelled) return
        if (value === null) { setText(null); setTextState('exceeded') }
        else { setText((prev) => (prev === value ? prev : value)); setTextState('idle') }
      },
      () => { if (!cancelled) { setText(null); setTextState('binary') } },
    )
    return () => { cancelled = true }
  }, [loadedBlob, wantDecode, resetKey])

  return { text, textState }
}

export function useMarkdownOutlineSync(opts: {
  markdown: boolean
  view: 'rich' | 'source'
  text: string | null
  modalBodyRef: RefObject<HTMLDivElement | null>
  markdownPreviewRef: RefObject<HTMLDivElement | null>
  resetKey: string
}): { markdownOutline: MarkdownOutlineHeadingNode[]; activeMarkdownHeading: number | undefined; refreshMarkdownReadingPosition: () => void; jumpToMarkdownHeading: (headingIndex: number) => void } {
  const { markdown, view, text, modalBodyRef, markdownPreviewRef, resetKey } = opts
  const [activeMarkdownHeading, setActiveMarkdownHeading] = useState<number | undefined>(undefined)
  const markdownOutline = useMemo(() => (markdown && text !== null ? buildMarkdownOutline(text) : []), [markdown, text])

  const jumpLocked = useRef(false)
  useLayoutEffect(() => { jumpLocked.current = false }, [resetKey, view])

  const refreshMarkdownReadingPosition = useCallback((): void => {
    if (jumpLocked.current) return
    const scroller = modalBodyRef.current
    const richContent = markdownPreviewRef.current
    if (!markdown || scroller === null || (view === 'rich' && richContent === null)) {
      setActiveMarkdownHeading(undefined)
      return
    }
    const line = getOutlineReadingLine(scroller)
    const headings = markdownOutline.flatMap(({ headingIndex, line: sourceLine }) => {
      const element = view === 'rich'
        ? richContent?.querySelector<HTMLElement>(`[data-heading-index="${headingIndex}"]`)
        : scroller.querySelector<HTMLElement>(`.code-line[data-line="${sourceLine}"]`)
      return element ? [{ headingIndex, element }] : []
    })
    const index = line === undefined ? 0 : Math.max(0, findOutlineReadingIndex(headings.length, (i) => headings[i]!.element.getBoundingClientRect().top, line))
    setActiveMarkdownHeading(headings[index]?.headingIndex)
  }, [markdown, view, markdownOutline, modalBodyRef, markdownPreviewRef])

  useLayoutEffect(() => {
    refreshMarkdownReadingPosition()
    const scroller = modalBodyRef.current
    if (scroller === null || markdownOutline.length === 0) return
    let frameId = 0
    const onScroll = (): void => {
      if (frameId !== 0) return
      frameId = requestAnimationFrame(() => { frameId = 0; refreshMarkdownReadingPosition() })
    }
    const stopListening = listenForOutlineScrollInput(scroller, () => { jumpLocked.current = false })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (frameId !== 0) cancelAnimationFrame(frameId)
      scroller.removeEventListener('scroll', onScroll)
      stopListening()
    }
  }, [resetKey, markdownOutline, modalBodyRef, refreshMarkdownReadingPosition])

  const jumpToMarkdownHeading = (headingIndex: number): void => {
    const heading = markdownOutline.find((node) => node.headingIndex === headingIndex)
    if (heading === undefined) return
    const target = view === 'rich'
      ? markdownPreviewRef.current?.querySelector<HTMLElement>(`[data-heading-index="${headingIndex}"]`)
      : modalBodyRef.current?.querySelector<HTMLElement>(`.code-line[data-line="${heading.line}"]`)
    if (target == null) return
    jumpLocked.current = true
    target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    setActiveMarkdownHeading(headingIndex)
  }

  return { markdownOutline, activeMarkdownHeading, refreshMarkdownReadingPosition, jumpToMarkdownHeading }
}

// ── Workspace File Opener ─────────────────────────────────────────────────────

export interface OpenWorkspaceFileRequest {
  readonly conversationId: number
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
  readonly mode?: RightStageTabMode
}
export interface OpenWorkspaceFileDeps {
  readonly openFilePreview: HelmxStoreValue['openFilePreview']
  readonly pushNotice: HelmxStoreValue['pushNotice']
  readonly t: WebMessageTranslator
  readonly isCurrent?: () => boolean
}
export interface WorkspaceFileOpener {
  readonly openingKey: string | null
  readonly openFile: (req: OpenWorkspaceFileRequest) => Promise<void>
}
export const workspaceFileRequestKey = (req: Pick<OpenWorkspaceFileRequest, 'conversationId' | 'path'>): string =>
  `${req.conversationId}:${req.path}`

export async function openWorkspaceFileVerified(
  req: OpenWorkspaceFileRequest,
  deps: OpenWorkspaceFileDeps,
  signal?: AbortSignal,
): Promise<{ ok: true; path: string } | { ok: false }> {
  try {
    const result = await conversationsApi.fetchWorkspaceFile(req.conversationId, req.path, {
      inline: true, scope: 'node', ...(signal !== undefined ? { signal } : {}),
    })
    if (signal?.aborted || deps.isCurrent?.() === false) return { ok: false }
    const canonicalPath = result.insideCwd === true && result.workspacePath !== undefined ? result.workspacePath : result.resolvedPath ?? req.path
    primeWorkspaceFilePrefetch(req.conversationId, canonicalPath, result)
    deps.openFilePreview({
      conversationId: req.conversationId, path: canonicalPath,
      ...(req.startLine !== undefined ? { startLine: req.startLine } : {}),
      ...(req.endLine !== undefined ? { endLine: req.endLine } : {}),
      ...(req.mode !== undefined ? { mode: req.mode } : {}),
    })
    return { ok: true, path: canonicalPath }
  } catch (error: unknown) {
    if (signal?.aborted || deps.isCurrent?.() === false || (error instanceof Error && error.name === 'AbortError')) return { ok: false }
    const missing = error instanceof ApiClientError && error.code === 'file_not_found'
    deps.pushNotice({
      type: 'notification', level: 'error',
      title: deps.t(missing ? 'conv.workspaceFile.notFound' : 'conv.workspaceFile.openFailed'),
      body: missing ? req.path : `${req.path} — ${errorText(error)}`,
    })
    return { ok: false }
  }
}

export function useWorkspaceFileOpener(): WorkspaceFileOpener {
  const { openFilePreview, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const [openingKey, setOpeningKey] = useState<string | null>(null)
  const inFlightKeysRef = useRef<Set<string>>(new Set())

  const openFile = useCallback(async (req: OpenWorkspaceFileRequest): Promise<void> => {
    const key = workspaceFileRequestKey(req)
    if (inFlightKeysRef.current.has(key)) return
    inFlightKeysRef.current.add(key)
    setOpeningKey(key)
    try {
      await openWorkspaceFileVerified(req, { openFilePreview, pushNotice, t })
    } finally {
      inFlightKeysRef.current.delete(key)
      setOpeningKey((cur) => (cur === key ? null : cur))
    }
  }, [openFilePreview, pushNotice, t])

  return { openingKey, openFile }
}

export const useOpenWorkspaceFile = (): ((req: OpenWorkspaceFileRequest) => Promise<void>) => useWorkspaceFileOpener().openFile

// ── Artifact & Workspace Preview Controllers ──────────────────────────────────

export function useArtifactPreview({ artifactId, conversationId }: { artifactId: string; conversationId?: number }) {
  const convArtifacts = useConversationArtifacts(conversationId)
  const { loadConversationArtifacts, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const { state, refreshing, revalidate } = useRefreshablePreviewBlobLoad(artifactId, (signal) => artifactsApi.fetchBlob(artifactId, true, signal))
  const [view, setView] = useState<'rich' | 'source'>('rich')
  const modalBodyRef = useRef<HTMLDivElement | null>(null)
  const markdownPreviewRef = useRef<HTMLDivElement | null>(null)
  const artifactsLoaded = conversationId !== undefined && convArtifacts !== undefined

  useEffect(() => { setView('rich') }, [artifactId])
  const loadArtifactsRef = useRef(loadConversationArtifacts); loadArtifactsRef.current = loadConversationArtifacts
  useEffect(() => {
    if (conversationId !== undefined && !artifactsLoaded) void loadArtifactsRef.current(conversationId)
  }, [conversationId, artifactsLoaded])

  const meta: PublicArtifactMetadata | undefined = useMemo(
    () => (conversationId === undefined ? undefined : (convArtifacts ?? []).find((a) => a.id === artifactId)),
    [convArtifacts, conversationId, artifactId],
  )
  const mime = state.phase === 'loaded' ? state.blob.type || meta?.mimeType || '' : (meta?.mimeType ?? '')
  const { text, textState } = useFilePreviewText(state.phase === 'loaded' ? state.blob : undefined, meta, mime)
  const name = meta?.name ?? artifactId
  const { isTextLike, markdown, language } = deriveFilePreviewKind(meta?.name, mime)
  const { markdownOutline, activeMarkdownHeading, refreshMarkdownReadingPosition, jumpToMarkdownHeading } = useMarkdownOutlineSync({
    markdown, view, text, modalBodyRef, markdownPreviewRef, resetKey: artifactId,
  })

  const download = useCallback((): void => {
    void artifactsApi.downloadToBrowser(artifactId, name).catch((error: unknown) =>
      pushNotice({ type: 'notification', level: 'error', title: t('conv.artifact.downloadFailed'), body: error instanceof Error ? error.message : String(error) }),
    )
  }, [artifactId, name, pushNotice, t])

  const retry = useCallback((): void => { void revalidate() }, [revalidate])
  return {
    state, refreshing, retry, meta, name, mime, view, setView, text, textState, isTextLike, markdown, language,
    markdownOutline, activeMarkdownHeading, refreshMarkdownReadingPosition, jumpToMarkdownHeading, modalBodyRef, markdownPreviewRef, download,
  }
}

export function useWorkspaceFilePreview({
  conversationId, path, startLine, endLine, active, onWindowModeChange,
}: {
  conversationId: number; path: string; startLine?: number; endLine?: number; active?: boolean; onWindowModeChange?: (mode: ModalWindowMode) => void
}) {
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const isActive = active !== false
  const resetKey = `${conversationId}:${path}`
  const [fileMetaState, setFileMetaState] = useState<{ key: string; resolvedPath?: string; insideCwd?: boolean }>({ key: resetKey })

  const loadWorkspaceFile = useCallback(async (signal: AbortSignal): Promise<Blob> => {
    const result = consumeWorkspaceFilePrefetch(conversationId, path) ??
      (await conversationsApi.fetchWorkspaceFile(conversationId, path, { inline: true, scope: 'node', signal }))
    setFileMetaState({
      key: resetKey,
      ...(result.resolvedPath !== undefined ? { resolvedPath: result.resolvedPath } : {}),
      ...(result.insideCwd !== undefined ? { insideCwd: result.insideCwd } : {}),
    })
    return result.blob
  }, [conversationId, path, resetKey])

  const { state, refreshing, refreshError, revalidate } = useRefreshablePreviewBlobLoad(resetKey, loadWorkspaceFile)
  const [view, setView] = useState<'rich' | 'source'>(() => (startLine !== undefined ? 'source' : 'rich'))
  const modalBodyRef = useRef<HTMLDivElement | null>(null)
  const markdownPreviewRef = useRef<HTMLDivElement | null>(null)
  const keepAliveBoundary = useKeepAliveBoundary()
  const windowModeRef = useRef<ModalWindowMode>('modal')
  const isActiveRef = useRef(isActive); isActiveRef.current = isActive
  const prevActiveRef = useRef(isActive)
  const prevResetKeyRef = useRef(resetKey)
  const lastFocusAttemptAtRef = useRef(0)
  const prevConvSnapshotRef = useRef<WorkspaceConversationWatchSnapshot>({})
  const prevViewIdentityRef = useRef({ conversationId, path, startLine })
  const prevConvIdRef = useRef(conversationId)
  const watchedSummary = useConversationSummary(conversationId)
  const onWindowModeChangeRef = useRef(onWindowModeChange); onWindowModeChangeRef.current = onWindowModeChange

  useEffect(() => {
    const prev = prevViewIdentityRef.current
    if (prev.conversationId === conversationId && prev.path === path && prev.startLine === startLine) return
    prevViewIdentityRef.current = { conversationId, path, startLine }
    setView(startLine !== undefined ? 'source' : 'rich')
  }, [conversationId, path, startLine])

  useEffect(() => { lastFocusAttemptAtRef.current = 0 }, [resetKey])
  useEffect(() => {
    if (prevConvIdRef.current !== conversationId) { prevConvIdRef.current = conversationId; prevConvSnapshotRef.current = {} }
  }, [conversationId])

  const triggerBackgroundRevalidate = useCallback((): void => {
    if (isActiveRef.current && windowModeRef.current !== 'minimized') void revalidate()
  }, [revalidate])

  useEffect(() => {
    const wasActive = prevActiveRef.current, keyChanged = prevResetKeyRef.current !== resetKey
    prevActiveRef.current = isActive; prevResetKeyRef.current = resetKey
    if (!wasActive && isActive && !keyChanged && windowModeRef.current !== 'minimized') {
      lastFocusAttemptAtRef.current = Date.now()
      void revalidate()
    }
    return () => { if (keepAliveBoundary?.isHidden() === true) prevActiveRef.current = false }
  }, [isActive, resetKey, revalidate, keepAliveBoundary])

  useEffect(() => {
    if (watchedSummary === undefined) return
    const nextSnap: WorkspaceConversationWatchSnapshot = { id: conversationId, status: watchedSummary.status, completionSeq: watchedSummary.completionSeq }
    const settled = hasWorkspaceConversationSettled(prevConvSnapshotRef.current, nextSnap)
    prevConvSnapshotRef.current = nextSnap
    if (settled) triggerBackgroundRevalidate()
  }, [conversationId, watchedSummary, triggerBackgroundRevalidate])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onFocusOrVisible = (): void => {
      if (document.visibilityState === 'hidden' || !isActiveRef.current || windowModeRef.current === 'minimized') return
      const now = Date.now()
      if (!shouldTriggerFocusRevalidate(lastFocusAttemptAtRef.current, now)) return
      lastFocusAttemptAtRef.current = now
      triggerBackgroundRevalidate()
    }
    const onVis = (): void => { if (document.visibilityState === 'visible') onFocusOrVisible() }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onVis)
    return () => { window.removeEventListener('focus', onFocusOrVisible); document.removeEventListener('visibilitychange', onVis) }
  }, [triggerBackgroundRevalidate])

  const handleWindowModeChange = useCallback((mode: ModalWindowMode): void => {
    const prevMode = windowModeRef.current
    windowModeRef.current = mode
    onWindowModeChangeRef.current?.(mode)
    if (prevMode === 'minimized' && mode !== 'minimized' && isActiveRef.current) {
      lastFocusAttemptAtRef.current = Date.now()
      void revalidate()
    }
  }, [revalidate])

  const handleManualRefresh = useCallback((): void => {
    void revalidate().then((res) => {
      if (!res.ok && res.aborted !== true && res.error !== undefined) {
        pushNotice({ type: 'notification', level: 'error', title: t('conv.workspaceFile.refreshFailed'), body: res.error })
      }
    })
  }, [revalidate, pushNotice, t])

  const activeMeta = fileMetaState.key === resetKey ? fileMetaState : undefined
  const insideCwd = activeMeta?.insideCwd ?? !isOutsideCwdPath(path)
  const resolvedPath = activeMeta?.resolvedPath
  const nodeId = watchedSummary?.nodeId
  const basePath = !insideCwd && resolvedPath !== undefined ? resolvedPath : path
  const sepIdx = Math.max(basePath.lastIndexOf('/'), basePath.lastIndexOf('\\'))
  const fileName = sepIdx === -1 ? basePath : basePath.slice(sepIdx + 1)
  const workspaceBaseDir = sepIdx > 0 ? basePath.slice(0, sepIdx) : sepIdx === 0 ? basePath[0] : undefined
  const fileMeta = useMemo(() => ({ name: fileName }), [fileName])
  const mime = state.phase === 'loaded' ? state.blob.type : ''
  const { text, textState } = useFilePreviewText(state.phase === 'loaded' ? state.blob : undefined, fileMeta, mime, resetKey)
  const { isTextLike, markdown, language } = deriveFilePreviewKind(fileName, mime)
  const { markdownOutline, activeMarkdownHeading, refreshMarkdownReadingPosition, jumpToMarkdownHeading } = useMarkdownOutlineSync({
    markdown, view, text, modalBodyRef, markdownPreviewRef, resetKey,
  })
  const highlightLines = useMemo<CodeLineRange | undefined>(
    () => (startLine !== undefined ? { start: startLine, ...(endLine !== undefined ? { end: endLine } : {}) } : undefined),
    [startLine, endLine],
  )
  const lineBadge = startLine !== undefined
    ? endLine !== undefined && endLine > startLine
      ? t('conv.workspaceFile.lineRange', { start: startLine, end: endLine })
      : t('conv.workspaceFile.lineSingle', { line: startLine })
    : null
  const download = useCallback((): void => {
    void conversationsApi.downloadWorkspaceFileToBrowser(conversationId, path, fileName).catch((error: unknown) =>
      pushNotice({ type: 'notification', level: 'error', title: t('conv.artifact.downloadFailed'), body: errorText(error) }),
    )
  }, [conversationId, path, fileName, pushNotice, t])

  return {
    state, refreshing, refreshError, staleVisible: refreshError !== null && state.phase === 'loaded',
    view, setView, fileName, workspaceBaseDir, resolvedPath, insideCwd, nodeId, mime, text, textState,
    isTextLike, markdown, language, markdownOutline, activeMarkdownHeading, refreshMarkdownReadingPosition, jumpToMarkdownHeading,
    highlightLines, lineBadge, modalBodyRef, markdownPreviewRef, handleWindowModeChange, handleManualRefresh, download,
  }
}
