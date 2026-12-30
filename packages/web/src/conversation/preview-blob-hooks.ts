/**
 * Unified preview blob/resource loaders, file-preview text/outline hooks,
 * workspace prefetch/opener, and artifact/workspace preview controllers.
 */
import { pickDefinedFields, workspaceBinding } from '@helmx/protocol/browser'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject, type SyntheticEvent } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  findOutlineReadingIndex, isVisibleForInteraction,
  getOutlineReadingLine,
  listenForOutlineScrollInput,
  useKeepAliveBoundary,
  useKeepAliveCleanup,
  useVisibleSubscription,
  type ZoomPanSize,
} from '@helmx/ui'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { MarkdownNoticeContext } from './markdown-notice-context.js'
import { ApiClientError, artifactsApi, conversationsApi, type WorkspaceFileFetchResult } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { PreviewModeContext, PreviewOwnerContext, previewSurfaceKey, type FilePreviewRequest } from '../lib/preview-model.js'
import { useConversationArtifacts, useConversationSummaryState, useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import type { DocumentTarget } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { decodePreviewText, htmlPreviewType, isMarkdown, looksLikeText, shouldDecodeText } from './artifact-preview-text.js'
import { detectLanguage } from './code-language.js'
import {
  buildMarkdownOutline,
  type MarkdownOutlineHeadingNode,
} from './outline-model.js'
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

export function usePreviewBlob<T extends BlobContent>(key: string, load: (signal: AbortSignal) => Promise<T | null>, active = true, verified?: { result?: T }) {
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

  const fetchBlob = useStableCallback(async (target: PreviewResource<T>, refreshing: boolean, initial?: T): Promise<true | string | undefined> => {
    target.request?.abort()
    const controller = new AbortController()
    target.request = controller
    const before = target.snapshot
    const previous = before.state.phase === 'loaded' ? before.state : undefined
    publish(target, { ...before, state: previous ?? LOADING_PREVIEW.state, refreshing })
    try {
      const content = initial ?? await load(controller.signal)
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
    // Reopening a mounted reader must consume its verified snapshot now. Refreshes always go to the node.
    const initial = verified?.result
    if (verified) verified.result = undefined
    if (initial || target.snapshot.state.phase !== 'loaded') void fetchBlob(target, false, initial)
    else if (target.snapshot.refreshing) publish(target, { ...target.snapshot, refreshing: false })
    return () => target.request?.abort()
  }, [key, boundary, dispose, fetchBlob, active, verified])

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

export const workspaceFileRequestKey = (req: Pick<FilePreviewRequest, 'conversationId' | 'path'>): string =>
  `${req.conversationId}:${req.path}`

const workspaceScope = (summary?: ConversationSummary) => summary && JSON.stringify([summary.nodeId ?? 'local', summary.cwd, summary.profileId])

export async function openWorkspaceFileVerified(
  store: HelmxExternalStore, req: FilePreviewRequest, pushNotice = store.actions.pushNotice, controller = new AbortController(),
): Promise<boolean> {
  store.previews.verifying?.abort()
  const { signal } = controller
  store.previews.verifying = controller
  const { source, conversationId } = req
  const origin = store.getNavSlice()
  const deleted = store.conversationDeletionCheck(conversationId)
  const cache = store.requestActions.conversationSummaries
  const scope = () => workspaceScope(cache.getConversationSummaryState(conversationId)?.summary)
  const isCurrent = () => {
    const nav = store.getNavSlice()
    return !signal.aborted && !store.isDisposed() && !deleted() &&
      (!source || (isVisibleForInteraction(source) && !source.closest('[data-conversation-staged="false"]'))) &&
      nav.activeModal === origin.activeModal && nav.primaryTarget === origin.primaryTarget &&
      nav.rightTarget === origin.rightTarget && nav.rightCollapsed === origin.rightCollapsed &&
      nav.rightStage.activeKey === origin.rightStage.activeKey && nav.rightLockKey === origin.rightLockKey
  }
  try {
    const summary = cache.getConversationSummaryState(conversationId)?.summary
    const workspace = workspaceScope(summary)
    if (!summary || !workspace) {
      pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('shell.nav.targetNotReady'), body: cache.getConversationSummaryState(conversationId)?.loadError ?? req.path })
      return false
    }
    const binding = workspaceBinding(summary)
    if (req.binding && binding !== req.binding) {
      pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('composer.standby.workspaceChanged') })
      return false
    }
    const result = await conversationsApi.fetchWorkspaceFile(req.conversationId, req.path, {
      inline: true, scope: req.binding ? 'workspace' : 'node', binding, signal,
    })
    if (!isCurrent()) return false
    const canonicalPath = result.insideCwd === true && result.workspacePath !== undefined ? result.workspacePath : result.resolvedPath ?? req.path
    if (workspace !== scope()) {
      pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('conv.workspaceFile.contextChanged') })
      return false
    }
    if (req.expectedRevision && req.expectedRevision !== result.revision) {
      pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('conv.workspaceFile.reselect') })
      return false
    }
    const file = { conversationId, path: req.binding ? req.path : canonicalPath, ...pickDefinedFields(req, 'startLine', 'endLine', 'binding', 'expectedRevision') }
    const key = previewSurfaceKey({ kind: 'file', ...file }, req.mode && store.getRightStageOwnerKey())
    store.previews.verified = { key, scope: workspace, result }
    store.actions.openFilePreview({ ...file, ...pickDefinedFields(req, 'mode', 'source', 'onPromote', 'position') })
    return true
  } catch (error: unknown) {
    if (!isCurrent() || (error instanceof Error && error.name === 'AbortError')) return false
    const missing = error instanceof ApiClientError && error.code === 'file_not_found'
    pushNotice({
      type: 'notification', level: 'error',
      title: store.ttInternal(missing ? 'conv.workspaceFile.notFound' : 'conv.workspaceFile.openFailed'),
      body: missing ? req.path : `${req.path} — ${errorText(error)}`,
    })
    return false
  } finally {
    if (store.previews.verifying === controller) store.previews.verifying = undefined
  }
}

export function useWorkspaceFileOpener(sourceKey?: string | null) {
  const store = useHelmxExternalStore()!
  const notice = useContext(MarkdownNoticeContext)
  const mode = useContext(PreviewModeContext)
  const [openingKey, setOpeningKey] = useState<string | null>(null)
  const pending = useRef<{ id: string; controller: AbortController } | null>(null)
  useLayoutEffect(() => () => pending.current?.controller.abort(), [sourceKey])
  const openFile = async (input: FilePreviewRequest) => {
    const req = mode && !input.mode && !input.source?.closest('.helmx-modal') ? { ...input, mode } : input
    const key = workspaceFileRequestKey(req)
    const id = JSON.stringify([key, req.startLine, req.endLine, req.mode, req.binding, req.expectedRevision])
    if (pending.current?.id === id && !pending.current.controller.signal.aborted) return
    const controller = new AbortController()
    pending.current = { id, controller }
    setOpeningKey(key)
    try { await openWorkspaceFileVerified(store, req, notice ?? undefined, controller) }
    finally {
      if (pending.current?.controller === controller) {
        pending.current = null
        setOpeningKey(null)
      }
    }
  }
  return { openingKey, openFile }
}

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

export function useDocumentPreview(target: DocumentTarget, active: boolean) {
  const file = target.kind === 'file' ? target : undefined
  const artifact = target.kind === 'artifact' ? target : undefined
  const { loadConversationArtifacts } = useStoreActions()
  const store = useHelmxExternalStore()!
  const { previews } = store
  const owner = useContext(PreviewOwnerContext)
  const summaryState = useConversationSummaryState(file?.conversationId)
  const watchedSummary = summaryState?.summary
  const workspace = workspaceScope(watchedSummary)
  const surface = previewSurfaceKey(target, owner)
  const verified = useSyncExternalStore(previews.subscribe, () =>
    workspace && previews.verified?.key === surface && previews.verified.scope === workspace ? previews.verified : undefined, () => undefined)
  const currentBinding = useMemo(() => watchedSummary && workspaceBinding(watchedSummary), [watchedSummary?.nodeId, watchedSummary?.cwd])
  const changed = !!file?.binding && !!currentBinding && file.binding !== currentBinding
  const resetKey = target.kind === 'file' ? JSON.stringify([workspace, workspaceFileRequestKey(target), target.binding, target.expectedRevision]) : `artifact:${target.artifactId}`
  const { state: resource, refreshing, refreshError, revalidate } = usePreviewBlob<WorkspaceFileFetchResult & { conversationId?: number }>(resetKey, async signal => {
    if (target.kind === 'artifact') return artifactsApi.fetchContent(target.artifactId, true, signal)
    const result = await conversationsApi.fetchWorkspaceFile(target.conversationId, target.path, {
      inline: true, scope: target.binding ? 'workspace' : 'node', binding: target.binding ?? currentBinding, signal,
    })
    if (target.expectedRevision && result.revision !== target.expectedRevision) throw new Error(store.ttInternal('conv.workspaceFile.reselect'))
    return result
  }, file ? !!workspace && !changed : active, verified)
  const error = changed ? store.ttInternal('composer.standby.workspaceChanged') : summaryState?.loadError
  const state = error ? { phase: 'error' as const, message: error } : resource
  const artifacts = useConversationArtifacts(artifact?.conversationId)
  useEffect(() => {
    if (active && artifact?.conversationId !== undefined && !artifacts) void loadConversationArtifacts(artifact.conversationId)
  }, [active, artifact?.conversationId, artifacts, loadConversationArtifacts])
  const meta = artifacts?.find(item => item.id === artifact?.artifactId)
  const loaded = state.phase === 'loaded' ? state : undefined
  const resolvedPath = loaded?.resolvedPath
  const insideCwd = !!file && (loaded?.insideCwd ?? !isOutsideCwdPath(file.path))
  const basePath = file ? (!insideCwd && resolvedPath) || file.path : ''
  const sep = Math.max(basePath.lastIndexOf('/'), basePath.lastIndexOf('\\'))
  const workspaceBaseDir = sep >= 0 ? basePath.slice(0, sep || 1) : undefined
  const name = target.kind === 'file' ? basePath.slice(sep + 1) : meta?.name ?? target.artifactId
  const mime = loaded?.blob.type || meta?.mimeType || ''
  const content = usePreviewContent(state, file ? name : meta?.name, mime, resetKey, file)
  const readingConversationId = file?.conversationId ?? loaded?.conversationId ?? meta?.conversationId
  const scope = readingConversationId === undefined ? '' : `conv:${readingConversationId}/`
  const readingScope = scope + (file ? `file:${JSON.stringify([workspace, resolvedPath ?? file.path])}` : resetKey)
  const download = () => target.kind === 'file'
    ? conversationsApi.downloadWorkspaceFileToBrowser(target.conversationId, target.path, name, target.binding)
    : artifactsApi.downloadToBrowser(target.artifactId, name)
  const { watchError, retry } = useFileUpdates(file, resetKey, watchedSummary, active && !!workspace && !changed, state.phase, revalidate)
  return {
    ...content, document: target, state, meta, name, readingConversationId, readingScope, download,
    workspaceBaseDir, resolvedPath, insideCwd, nodeId: watchedSummary?.nodeId, workspace: watchedSummary,
    retry: file && summaryState?.loadError ? () => {
      store.requestActions.conversationSummaries.reloadConversationSummary(file.conversationId)
      return undefined
    } : retry,
    refreshing, watchError, refreshError, staleVisible: refreshError !== null && !!loaded,
  }
}

export type PreviewControllerState = ReturnType<typeof useDocumentPreview>

function useFileUpdates(file: Extract<DocumentTarget, { kind: 'file' }> | undefined, resetKey: string,
  watchedSummary: ConversationSummary | undefined, isActive: boolean, phase: FilePreviewLoadState['phase'],
  revalidate: () => Promise<true | string | undefined>) {
  const { conversationId, path, binding } = file ?? {}
  const keepAliveBoundary = useKeepAliveBoundary()
  const previousVisibility = useRef({ active: isActive, key: resetKey })
  const lastFocusAttempt = useRef(0)
  const previousSummary = useRef<WorkspaceConversationWatchSnapshot>({})
  const [watchError, setWatchError] = useState<string | null>(null)
  const [watchAttempt, setWatchAttempt] = useState(0)
  // A workspace change or manual retry starts a new subscription even for the same relative path.
  const subscribe = useCallback((signal: AbortSignal) => {
    setWatchError(null)
    if (conversationId !== undefined && path !== undefined) subscribeWorkspaceFile(conversationId, path, signal, revalidate, setWatchError, binding)
  }, [conversationId, path, resetKey, watchAttempt, revalidate])
  useVisibleSubscription({ active: isActive && phase !== 'loading', subscribe })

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
    if (!isActive) return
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
  }, [isActive, refreshVisible])

  const retry = useStableCallback(() => {
    if (watchError) setWatchAttempt((attempt) => attempt + 1)
    return revalidate()
  })

  return { watchError: file && phase !== 'loading' ? watchError : null, retry }
}
