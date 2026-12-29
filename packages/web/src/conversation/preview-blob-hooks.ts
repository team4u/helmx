/**
 * Unified preview blob/resource loaders, file-preview text/outline hooks,
 * workspace prefetch/opener, and artifact/workspace preview controllers.
 */
import { pickDefinedFields } from '@helmx/protocol/browser'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type SyntheticEvent } from 'react'
import type { ConversationSummary, PublicArtifactMetadata } from '@helmx/protocol/browser'
import {
  findOutlineReadingIndex,
  getOutlineReadingLine,
  listenForOutlineScrollInput,
  useKeepAliveBoundary,
  useKeepAliveCleanup,
  useVisibleSubscription,
  type ZoomPanSize,
} from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ApiClientError, artifactsApi, conversationsApi, type WorkspaceFileFetchResult } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import type { FilePreviewRequest } from '../lib/preview-model.js'
import { useConversationArtifacts, useConversationSummary, useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import type { HelmxStoreValue } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { decodePreviewText, htmlPreviewType, isMarkdown, looksLikeText, shouldDecodeText } from './artifact-preview-text.js'
import { detectLanguage } from './code-language.js'
import {
  buildMarkdownOutline,
  type MarkdownOutlineHeadingNode,
} from './outline-model.js'
import type { CodeLineRange } from './syntax-code-model.js'
import { subscribeWorkspaceFile } from './workspace-file-watch.js'
import { isOutsideCwdPath } from './workspace-file-url.js'

function revokeObjectUrl(url: string): void {
  URL.revokeObjectURL?.(url)
}

const canCreateObjectUrl = (): boolean => typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'

type BlobContent = { readonly blob: Blob }
export type FilePreviewLoadState<T extends BlobContent = BlobContent> =
  | { phase: 'loading' | 'empty' }
  | { phase: 'error'; message: string }
  | ({ phase: 'loaded'; blobUrl: string } & T)

interface PreviewSnapshot<T extends BlobContent> {
  state: FilePreviewLoadState<T>
  refreshing: boolean
  refreshError: string | null
}

interface PreviewResource<T extends BlobContent> {
  key: string
  snapshot: PreviewSnapshot<T>
  urls: Set<string>
  request?: AbortController
}

const LOADING_PREVIEW = { state: { phase: 'loading' }, refreshing: false, refreshError: null } as const

async function sameBlob(a: Blob, b: Blob): Promise<boolean> {
  if (a === b) return true
  if (a.type !== b.type || a.size !== b.size) return false
  const read = (blob: Blob) => typeof blob.arrayBuffer === 'function' ? blob.arrayBuffer() : new Response(blob).arrayBuffer()
  const [left, right] = await Promise.all([read(a), read(b)])
  const rightBytes = new Uint8Array(right)
  return new Uint8Array(left).every((byte, index) => byte === rightBytes[index])
}

export function usePreviewBlob<T extends BlobContent>(key: string, load: (signal: AbortSignal) => Promise<T | null>, active = true) {
  const boundary = useKeepAliveBoundary()
  const resource = useRef<PreviewResource<T> | null>(null)
  const [rendered, setRendered] = useState<{ resource: PreviewResource<T>; snapshot: PreviewSnapshot<T> }>()
  const snapshot = rendered?.resource.key === key ? rendered.snapshot : LOADING_PREVIEW
  const blobUrl = snapshot.state.phase === 'loaded' ? snapshot.state.blobUrl : null

  const publish = (target: PreviewResource<T>, next: PreviewSnapshot<T>): void => {
    target.snapshot = next
    setRendered({ resource: target, snapshot: next })
  }
  const dispose = useCallback((): void => {
    const target = resource.current
    if (target === null) return
    resource.current = null
    target.request?.abort()
    for (const url of target.urls) revokeObjectUrl(url)
  }, [])
  useKeepAliveCleanup(dispose)

  const fetchBlob = useStableCallback(async (target: PreviewResource<T>, refreshing: boolean): Promise<true | string | undefined> => {
    target.request?.abort()
    const controller = new AbortController()
    target.request = controller
    const before = target.snapshot
    const previous = before.state.phase === 'loaded' ? before.state : undefined
    publish(target, { ...before, state: previous ?? LOADING_PREVIEW.state, refreshing })
    try {
      const content = await load(controller.signal)
      if (controller.signal.aborted) return
      if (content === null) {
        publish(target, { state: { phase: 'empty' }, refreshing: false, refreshError: null })
        return true
      }
      const unchanged = previous !== undefined && await sameBlob(previous.blob, content.blob)
      if (controller.signal.aborted) return
      const blob = unchanged ? previous.blob : content.blob
      const blobUrl = unchanged ? previous.blobUrl : URL.createObjectURL(blob)
      target.urls.add(blobUrl)
      publish(target, { state: { ...content, phase: 'loaded', blob, blobUrl }, refreshing: false, refreshError: null })
      return true
    } catch (error) {
      if (controller.signal.aborted) return
      const message = errorText(error)
      publish(target, previous === undefined
        ? { state: { phase: 'error', message }, refreshing: false, refreshError: null }
        : { state: previous, refreshing: false, refreshError: message })
      return message
    } finally {
      if (target.request === controller) target.request = undefined
    }
  })

  useEffect(() => {
    if (!active) return
    let target = resource.current
    if (target?.key !== key) {
      dispose()
      target = { key, snapshot: LOADING_PREVIEW, urls: new Set() }
      resource.current = target
    }
    if (target.snapshot.state.phase !== 'loaded') void fetchBlob(target, false)
    else if (target.snapshot.refreshing) publish(target, { ...target.snapshot, refreshing: false })
    return () => target.request?.abort()
  }, [key, boundary, dispose, fetchBlob, active])

  // Keep the rendered URL until its replacement commits. A newer response may already be queued.
  useEffect(() => {
    const target = resource.current
    if (target?.key !== key) return
    const queued = target.snapshot.state
    for (const url of target.urls) {
      if (url === blobUrl || (queued.phase === 'loaded' && url === queued.blobUrl)) continue
      revokeObjectUrl(url)
      target.urls.delete(url)
    }
  }, [key, blobUrl, snapshot])

  const revalidate = useStableCallback(async (): Promise<true | string | undefined> => {
    const target = resource.current
    if (!active || target?.key !== key || boundary?.isHidden() || target.snapshot.state.phase === 'loading') return
    return fetchBlob(target, true)
  })
  return { ...snapshot, revalidate }
}

export function useKeepAliveBlobUrl(
  key: string,
  load: (signal: AbortSignal) => Promise<Blob>,
  options?: { readonly rejectEmpty?: boolean },
) {
  const { state } = usePreviewBlob(key, async (signal) => {
    if (!canCreateObjectUrl() || typeof URL.revokeObjectURL !== 'function') return null
    const blob = await load(signal)
    return options?.rejectEmpty === true && blob.size === 0 ? null : { blob }
  })
  return {
    url: state.phase === 'loaded' ? state.blobUrl : null,
    mime: state.phase === 'loaded' ? state.blob.type.toLowerCase() : '',
    loading: state.phase === 'loading',
    error: state.phase === 'error' ? state.message : null,
  }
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
      for (const entry of cache.values()) revokeObjectUrl(entry.url)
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
      if (prev !== undefined) revokeObjectUrl(prev.url)
      cache.set(item.key, { file: item.file, url: URL.createObjectURL(item.file) })
      changed = true
    }
    for (const [key, entry] of cache.entries()) {
      if (!activeKeys.has(key)) { revokeObjectUrl(entry.url); cache.delete(key); changed = true }
    }
    if (!changed) return
    if (cache.size === 0) setUrlMap(EMPTY_PREVIEW_MAP)
    else setUrlMap(new Map(Array.from(cache.entries(), ([k, e]) => [k, e.url])))
  }, [items])

  useKeepAliveCleanup(() => {
    for (const entry of cacheRef.current.values()) revokeObjectUrl(entry.url)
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
  isTextLike: boolean; markdown: boolean; language: string; html?: 'html' | 'zip'
}

export function deriveFilePreviewKind(name: string | undefined, mime: string): FilePreviewKind {
  const isImage = mime.startsWith('image/')
  const isAudio = mime.startsWith('audio/')
  const isVideo = mime.startsWith('video/')
  const isPdf = mime === 'application/pdf'
  const html = htmlPreviewType(name, mime)
  const markdown = !html && isMarkdown(name, mime)
  const isTextLike = !isImage && !isAudio && !isVideo && !isPdf && (looksLikeText(mime) || markdown || shouldDecodeText({ name }, mime))
  return { isImage, isAudio, isVideo, isPdf, isTextLike, markdown, html, language: html ? 'xml' : markdown ? 'markdown' : detectLanguage(name, mime) }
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

type PrefetchEntry = { readonly result: WorkspaceFileFetchResult; readonly expiresAt: number }
const workspacePrefetch = new WeakMap<HelmxStoreValue['openFilePreview'], Map<string, PrefetchEntry>>()

function primeWorkspaceFilePrefetch(open: HelmxStoreValue['openFilePreview'], key: string, result: WorkspaceFileFetchResult): void {
  const now = Date.now()
  const cache = workspacePrefetch.get(open) ?? new Map<string, PrefetchEntry>()
  for (const [entryKey, entry] of cache) if (entry.expiresAt <= now) cache.delete(entryKey)
  cache.delete(key)
  const oldest = cache.keys().next().value
  if (cache.size >= 8 && oldest !== undefined) cache.delete(oldest)
  cache.set(key, { result, expiresAt: now + 5_000 })
  workspacePrefetch.set(open, cache)
}

function consumeWorkspaceFilePrefetch(open: HelmxStoreValue['openFilePreview'], key: string): WorkspaceFileFetchResult | undefined {
  const cache = workspacePrefetch.get(open)
  const entry = cache?.get(key)
  cache?.delete(key)
  return entry !== undefined && entry.expiresAt > Date.now() ? entry.result : undefined
}

export type FilePreviewTextState = 'idle' | 'decoding' | 'exceeded' | 'binary'

function useFilePreviewText(
  loadedBlob: Blob | undefined,
  meta: { name?: string } | undefined,
  mime: string,
  resetKey?: string,
): { text: string | null; textState: FilePreviewTextState } {
  const [decoded, setDecoded] = useState<{ blob: Blob; key?: string; text: string | null; binary?: boolean }>()
  const wantDecode = loadedBlob !== undefined && shouldDecodeText(meta, mime)

  useEffect(() => {
    if (!wantDecode) {
      setDecoded(undefined)
      return
    }
    if (decoded?.blob === loadedBlob && decoded.key === resetKey) return
    let cancelled = false
    void decodePreviewText(loadedBlob).then(
      (text) => { if (!cancelled) setDecoded({ blob: loadedBlob, key: resetKey, text }) },
      () => { if (!cancelled) setDecoded({ blob: loadedBlob, key: resetKey, text: null, binary: true }) },
    )
    return () => { cancelled = true }
  }, [loadedBlob, wantDecode, resetKey])

  if (!wantDecode) return { text: null, textState: loadedBlob === undefined ? 'idle' : 'binary' }
  if (decoded?.key === resetKey && decoded?.blob === loadedBlob) {
    return { text: decoded.text, textState: decoded.binary ? 'binary' : decoded.text === null ? 'exceeded' : 'idle' }
  }
  if (resetKey !== undefined && decoded?.key === resetKey && decoded.text !== null) return { text: decoded.text, textState: 'idle' }
  return { text: null, textState: 'decoding' }
}

function useMarkdownOutlineSync(opts: {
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

export type OpenWorkspaceFileRequest = FilePreviewRequest
export interface OpenWorkspaceFileDeps {
  readonly openFilePreview: HelmxStoreValue['openFilePreview']
  readonly pushNotice: HelmxStoreValue['pushNotice']
  readonly t: WebMessageTranslator
  readonly isCurrent?: () => boolean
  readonly getConversationSummary: ((id: number) => ConversationSummary | undefined) | undefined
}
export interface WorkspaceFileOpener {
  readonly openingKey: string | null
  readonly openFile: (req: OpenWorkspaceFileRequest) => Promise<void>
}
export const workspaceFileRequestKey = (req: Pick<OpenWorkspaceFileRequest, 'conversationId' | 'path'>): string =>
  `${req.conversationId}:${req.path}`

const workspaceScope = (summary?: ConversationSummary) => JSON.stringify([summary?.nodeId ?? 'local', summary?.cwd, summary?.profileId])

export async function openWorkspaceFileVerified(
  req: OpenWorkspaceFileRequest,
  deps: OpenWorkspaceFileDeps,
  signal?: AbortSignal,
): Promise<{ ok: true; path: string } | { ok: false }> {
  try {
    const scope = workspaceScope(deps.getConversationSummary?.(req.conversationId))
    const result = await conversationsApi.fetchWorkspaceFile(req.conversationId, req.path, {
      inline: true, scope: 'node', ...(signal !== undefined ? { signal } : {}),
    })
    if (signal?.aborted || deps.isCurrent?.() === false) return { ok: false }
    const canonicalPath = result.insideCwd === true && result.workspacePath !== undefined ? result.workspacePath : result.resolvedPath ?? req.path
    if (scope !== workspaceScope(deps.getConversationSummary?.(req.conversationId))) {
      deps.pushNotice({ type: 'notification', level: 'warning', title: deps.t('conv.workspaceFile.contextChanged') })
      return { ok: false }
    }
    primeWorkspaceFilePrefetch(deps.openFilePreview, `${scope}:${workspaceFileRequestKey({ ...req, path: canonicalPath })}`, result)
    deps.openFilePreview({
      conversationId: req.conversationId, path: canonicalPath,
      ...pickDefinedFields(req, 'startLine', 'endLine', 'mode', 'source', 'onPromote', 'position'),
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
  const getConversationSummary = useHelmxExternalStore()?.getConversationSummary
  const inFlightKeysRef = useRef<Set<string>>(new Set())

  const openFile = useCallback(async (req: OpenWorkspaceFileRequest): Promise<void> => {
    const key = workspaceFileRequestKey(req)
    if (inFlightKeysRef.current.has(key)) return
    inFlightKeysRef.current.add(key)
    setOpeningKey(key)
    try {
      await openWorkspaceFileVerified(req, { openFilePreview, pushNotice, t, getConversationSummary })
    } finally {
      inFlightKeysRef.current.delete(key)
      setOpeningKey((cur) => (cur === key ? null : cur))
    }
  }, [openFilePreview, pushNotice, t, getConversationSummary])

  return { openingKey, openFile }
}

export const useOpenWorkspaceFile = (): ((req: OpenWorkspaceFileRequest) => Promise<void>) => useWorkspaceFileOpener().openFile

// ── Artifact & Workspace Preview Controllers ──────────────────────────────────

function usePreviewContent(state: FilePreviewLoadState, name: string | undefined, mime: string, resetKey: string, workspace?: { startLine?: number; endLine?: number }) {
  const initialView = workspace?.startLine === undefined ? 'rich' : 'source'
  const key = workspace ? `${resetKey}:${workspace.startLine ?? ''}:${workspace.endLine ?? ''}` : resetKey
  const [mode, setMode] = useState<{ key: string; view: 'rich' | 'source' }>({ key, view: initialView })
  // Workspace line jumps reset the view. Artifacts remember the most recently chosen view by ID.
  if (workspace && mode.key !== key) setMode({ key, view: initialView })
  const view = mode.key === key ? mode.view : initialView
  const setView = useStableCallback((view: 'rich' | 'source') => setMode({ key, view }))
  const modalBodyRef = useRef<HTMLDivElement | null>(null)
  const markdownPreviewRef = useRef<HTMLDivElement | null>(null)
  const { text, textState } = useFilePreviewText(state.phase === 'loaded' ? state.blob : undefined, { name }, mime, workspace ? resetKey : undefined)
  const { isTextLike, markdown, language, html } = deriveFilePreviewKind(name, mime)
  const outline = useMarkdownOutlineSync({ markdown, view, text, modalBodyRef, markdownPreviewRef, resetKey })
  return { view, setView, text, textState, isTextLike, markdown, language, html, mime, modalBodyRef, markdownPreviewRef, ...outline }
}

export function useArtifactPreview({ artifactId, conversationId, active = true }: { artifactId: string; conversationId?: number; active?: boolean }) {
  const convArtifacts = useConversationArtifacts(conversationId)
  const { loadConversationArtifacts } = useStoreActions()
  const { state, refreshing, revalidate } = usePreviewBlob(artifactId, (signal) => artifactsApi.fetchContent(artifactId, true, signal), active)
  const artifactsLoaded = conversationId !== undefined && convArtifacts !== undefined

  const loadArtifactsRef = useRef(loadConversationArtifacts); loadArtifactsRef.current = loadConversationArtifacts
  useEffect(() => {
    if (active && conversationId !== undefined && !artifactsLoaded) void loadArtifactsRef.current(conversationId)
  }, [active, conversationId, artifactsLoaded])

  const meta: PublicArtifactMetadata | undefined = useMemo(
    () => (conversationId === undefined ? undefined : (convArtifacts ?? []).find((a) => a.id === artifactId)),
    [convArtifacts, conversationId, artifactId],
  )
  const mime = state.phase === 'loaded' ? state.blob.type || meta?.mimeType || '' : (meta?.mimeType ?? '')
  const content = usePreviewContent(state, meta?.name, mime, artifactId)
  const name = meta?.name ?? artifactId
  const download = useCallback(() => artifactsApi.downloadToBrowser(artifactId, name), [artifactId, name])

  const retry = useCallback((): void => { void revalidate() }, [revalidate])
  const document = { kind: 'artifact-preview', artifactId, conversationId } as const
  const readingConversationId = (state.phase === 'loaded' ? state.conversationId : undefined) ?? meta?.conversationId
  const readingScope = readingConversationId === undefined ? `artifact:${artifactId}` : `conv:${readingConversationId}/artifact:${artifactId}`
  return { document, readingScope, readingConversationId, state, refreshing, retry, meta, name, ...content, download }
}

export function useWorkspaceFilePreview({
  conversationId, path, startLine, endLine, active,
}: {
  conversationId: number; path: string; startLine?: number; endLine?: number; active?: boolean
}) {
  const { openFilePreview } = useStoreActions()
  const isActive = active !== false
  const watchedSummary = useConversationSummary(conversationId)
  const workspace = workspaceScope(watchedSummary)
  const resetKey = `${workspace}:${workspaceFileRequestKey({ conversationId, path })}`
  const { state, refreshing, refreshError, revalidate } = usePreviewBlob(resetKey, async (signal) =>
    consumeWorkspaceFilePrefetch(openFilePreview, resetKey) ??
    conversationsApi.fetchWorkspaceFile(conversationId, path, { inline: true, scope: 'node', signal }),
  )
  const keepAliveBoundary = useKeepAliveBoundary()
  const previousVisibility = useRef({ active: isActive, key: resetKey })
  const lastFocusAttempt = useRef(0)
  const previousSummary = useRef<WorkspaceConversationWatchSnapshot>({})
  const [watchError, setWatchError] = useState<string | null>(null)
  const [watchAttempt, setWatchAttempt] = useState(0)
  // A workspace change or manual retry starts a new subscription even for the same relative path.
  const subscribe = useCallback((signal: AbortSignal) => {
    setWatchError(null)
    subscribeWorkspaceFile(conversationId, path, signal, revalidate, setWatchError)
  }, [conversationId, path, workspace, watchAttempt, revalidate])
  useVisibleSubscription({ active: isActive && state.phase !== 'loading', subscribe })

  const refreshVisible = useStableCallback((afterFocus = false): void => {
    if (!isActive || document.hidden) return
    if (afterFocus) lastFocusAttempt.current = Date.now()
    void revalidate()
  })

  useEffect(() => {
    const previous = previousVisibility.current
    previousVisibility.current = { active: isActive, key: resetKey }
    if (previous.key !== resetKey) lastFocusAttempt.current = 0
    else if (!previous.active && isActive) refreshVisible(true)
    return () => {
      if (keepAliveBoundary?.isHidden()) previousVisibility.current.active = false
    }
  }, [isActive, resetKey, refreshVisible, keepAliveBoundary])

  useEffect(() => {
    if (watchedSummary === undefined) {
      if (previousSummary.current.id !== conversationId) previousSummary.current = { id: conversationId }
      return
    }
    const next = { id: conversationId, status: watchedSummary.status, completionSeq: watchedSummary.completionSeq }
    const settled = hasWorkspaceConversationSettled(previousSummary.current, next)
    previousSummary.current = next
    if (settled) refreshVisible()
  }, [conversationId, watchedSummary?.status, watchedSummary?.completionSeq, refreshVisible])

  useEffect(() => {
    const onFocus = (): void => {
      if (document.visibilityState !== 'hidden' && shouldTriggerFocusRevalidate(lastFocusAttempt.current, Date.now())) refreshVisible(true)
    }
    const onVisibilityChange = (): void => { if (document.visibilityState === 'visible') onFocus() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refreshVisible])

  const retry = useStableCallback(() => {
    if (watchError) setWatchAttempt((attempt) => attempt + 1)
    return revalidate()
  })

  const activeMeta = state.phase === 'loaded' ? state : undefined
  const insideCwd = activeMeta?.insideCwd ?? !isOutsideCwdPath(path)
  const resolvedPath = activeMeta?.resolvedPath
  const readingScope = `conv:${conversationId}/file:${JSON.stringify([workspace, resolvedPath ?? path])}`
  const nodeId = watchedSummary?.nodeId
  const basePath = !insideCwd && resolvedPath !== undefined ? resolvedPath : path
  const sepIdx = Math.max(basePath.lastIndexOf('/'), basePath.lastIndexOf('\\'))
  const fileName = sepIdx === -1 ? basePath : basePath.slice(sepIdx + 1)
  const workspaceBaseDir = sepIdx > 0 ? basePath.slice(0, sepIdx) : sepIdx === 0 ? basePath[0] : undefined
  const content = usePreviewContent(state, fileName, activeMeta?.blob.type ?? '', resetKey, { startLine, endLine })
  const highlightLines = useMemo<CodeLineRange | undefined>(
    () => (startLine !== undefined ? { start: startLine, ...(endLine !== undefined ? { end: endLine } : {}) } : undefined),
    [startLine, endLine],
  )
  const download = useCallback(() => conversationsApi.downloadWorkspaceFileToBrowser(conversationId, path, fileName), [conversationId, path, fileName])

  const documentTarget = { kind: 'workspace-file', conversationId, path, startLine, endLine } as const
  return {
    document: documentTarget, readingScope, readingConversationId: conversationId, state, refreshing, watchError, refreshError, staleVisible: refreshError !== null && state.phase === 'loaded',
    ...content, name: fileName, workspaceBaseDir, resolvedPath, insideCwd, nodeId, highlightLines,
    retry, download,
  }
}

export type PreviewControllerState = ReturnType<typeof useArtifactPreview | typeof useWorkspaceFilePreview>
