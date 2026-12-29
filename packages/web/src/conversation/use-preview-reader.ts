import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useReadingPosition, type ZoomPanOffset } from '@helmx/ui'
import { captureMarkdownViewport, collectMarkdownBlocks, restoreMarkdownViewport } from '@helmx/plugin-client'
import { parsePreviewPosition, PreviewOwnerContext, previewSurfaceKey, type PreviewPosition } from '../lib/preview-model.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import type { PreviewControllerState } from './preview-blob-hooks.js'
import type { HtmlPreviewState } from './use-html-preview.js'
import type { CodeLineRange } from './syntax-code-model.js'

const subscribeEmpty = () => () => {}
const initialZoom = { scale: 1, offset: { x: 0, y: 0 } }

export function usePreviewReader(modal: boolean, active: boolean, preview: PreviewControllerState, html: HtmlPreviewState | undefined, range?: CodeLineRange, restoreRange?: (range: CodeLineRange | null) => void) {
  const doc = preview.document
  const store = useHelmxExternalStore()
  const memory = store?.previews
  const owner = useContext(PreviewOwnerContext)
  const key = previewSurfaceKey(doc, modal ? undefined : owner ?? store?.getRightStageOwnerKey())
  const subscribe = memory?.subscribe ?? subscribeEmpty
  const siblings = useSyncExternalStore(subscribe, () => memory?.group(key), () => undefined)
  const request = useSyncExternalStore(subscribe, () => memory?.pending(key), () => undefined)
  const [wrapped, setWrapped] = useState(false)
  const [zoom, setZoom] = useState<{ scale: number; offset: ZoomPanOffset }>(initialZoom)
  const [readerKey, setReaderKey] = useState(preview.readingScope)
  if (readerKey !== preview.readingScope) {
    setReaderKey(preview.readingScope)
    setWrapped(false)
    setZoom(initialZoom)
  }
  const contentRef = useRef<HTMLDivElement | null>(null)
  const text = html?.source ?? preview.text
  const managesScroll = preview.isTextLike && !html
  const getBlocks = (body: HTMLElement) => collectMarkdownBlocks(contentRef.current ?? body, {
    source: !preview.markdown || preview.view === 'source', revision: text,
  })
  const archive = preview.html === 'zip' ? html : undefined
  const ready = preview.state.phase === 'loaded' && preview.textState !== 'decoding' && (!archive || !!archive.path || archive.invalidArchive)
  const read = (body: HTMLElement): PreviewPosition => ({
    view: preview.view, wrapped, range, ...zoom, archivePage: archive?.path,
    top: body.scrollTop, left: body.querySelector('.preview-modal-code .code-block-pre')?.scrollLeft ?? 0,
    viewport: managesScroll ? captureMarkdownViewport(body, getBlocks(body)) : undefined,
    time: body.querySelector<HTMLMediaElement>('video,audio')?.currentTime,
  })
  const configure = (position: PreviewPosition) => {
    if (position.archivePage && archive?.pages.includes(position.archivePage) && archive.path !== position.archivePage) archive.setPath(position.archivePage)
    if (preview.view !== position.view) preview.setView(position.view)
    if (wrapped !== position.wrapped) setWrapped(position.wrapped)
    if (zoom.scale !== position.scale || zoom.offset.x !== position.offset.x || zoom.offset.y !== position.offset.y) {
      setZoom({ scale: position.scale, offset: position.offset })
    }
  }
  const reading = useReadingPosition<PreviewPosition>({
    scopeKey: preview.readingScope, storageKey: 'preview-reading-position', scroller: preview.modalBodyRef,
    active, ready: ready && request === undefined,
    maintain: managesScroll ? { content: contentRef, revision: text } : undefined,
    canSave: () => !store || (store.getState().auth.authenticated && preview.readingConversationId !== undefined &&
      store.requestActions.conversationSummaries.getConversationSummaryState(preview.readingConversationId)?.summary !== undefined),
    parse: parsePreviewPosition,
    capture: (body) => {
      const position = read(body)
      const defaultView = doc.kind !== 'file' || doc.startLine === undefined
      return defaultView && position.top <= 4 && position.left === 0 && position.view === 'rich' && !position.wrapped &&
        position.scale === 1 && position.offset.x === 0 && position.offset.y === 0 && !position.time && !position.archivePage ? null : position
    },
    restore: (body, position, reason) => {
      if (reason === 'open') {
        configure(position)
        if (preview.view !== position.view || wrapped !== position.wrapped) return false
        if (position.range && (range?.start !== position.range.start || range.end !== position.range.end)) restoreRange?.(position.range)
      }
      if (position.viewport) {
        restoreMarkdownViewport(body, getBlocks(body), position.viewport, 0, { sourceLine: position.matchSourceLine, preserveEnd: reason === 'layout' })
      } else body.scrollTop = position.top
      const pre = body.querySelector('.preview-modal-code .code-block-pre')
      if (pre) pre.scrollLeft = position.left
      preview.refreshMarkdownReadingPosition()
      const media = reason === 'open' ? body.querySelector<HTMLMediaElement>('video,audio') : null
      if (media && position.time !== undefined) {
        const time = position.time
        if (media.readyState > 0) media.currentTime = time
        else media.addEventListener('loadedmetadata', () => { if (media.isConnected) media.currentTime = time }, { once: true })
      }
    },
  })
  const [jump, setJump] = useState<{ key: string; line: number }>()
  const initialized = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (!active || !ready) return
    const incoming = request && memory?.take(key)
    const first = initialized.current !== key
    initialized.current = key
    if (incoming && 'position' in incoming) {
      if (html?.running) html.toggleRunning()
      configure(incoming.position)
      restoreRange?.(incoming.position.range ?? null)
      reading.restoreTo(incoming.position)
      return
    }
    const standaloneModal = modal && store?.getActiveModal() == null
    const line = incoming && 'line' in incoming ? incoming.line
      : first && standaloneModal && !reading.pending && doc.kind === 'file' ? doc.startLine : undefined
    if (line === undefined) return
    reading.beginNavigation()
    preview.setView('source')
    setJump({ key, line })
  })
  useLayoutEffect(() => {
    if (jump?.key !== key || !active || !ready || preview.view !== 'source' || text === null) return
    const body = preview.modalBodyRef.current
    const line = body?.querySelector<HTMLElement>(`[data-line="${jump.line}"]`)
    line?.scrollIntoView?.({ block: 'center' })
    setJump(undefined)
  }, [active, jump, key, preview.view, preview.modalBodyRef, ready, text])

  const playback = useRef<{ key: string; second: number } | undefined>(undefined)
  const rememberPlayback = (media: HTMLMediaElement) => {
    const body = preview.modalBodyRef.current
    const second = Math.floor(media.currentTime)
    if (!body || reading.isPending() || (playback.current?.key === key && playback.current.second === second)) return
    playback.current = { key, second }
    reading.savePosition({ ...read(body), time: media.currentTime })
  }
  const zoomEdited = useRef<string | undefined>(undefined)
  const rememberZoom = (update: (current: typeof zoom) => typeof zoom) => {
    zoomEdited.current = key
    setZoom(update)
  }
  const archiveState = useRef<{ key: string; path?: string } | undefined>(undefined)
  useLayoutEffect(() => {
    if (!ready || !active || reading.isPending()) return
    const previous = archiveState.current
    const path = archive?.path
    archiveState.current = { key, path }
    const body = preview.modalBodyRef.current
    if (body && (zoomEdited.current === key || (previous?.key === key && path && previous.path !== path))) reading.savePosition(read(body))
    zoomEdited.current = undefined
  })
  const setView = useStableCallback((view: PreviewPosition['view']) => {
    const body = preview.modalBodyRef.current
    preview.setView(view)
    if (!body?.clientHeight || !ready || view === preview.view) return
    const position = read(body)
    reading.restoreTo({ ...position, view, matchSourceLine: true }, true)
  })
  const toggleWrap = () => {
    const body = preview.modalBodyRef.current
    if (body?.clientHeight && ready) reading.restoreTo({ ...read(body), wrapped: !wrapped }, true)
    setWrapped(!wrapped)
  }
  const pin = () => {
    const body = preview.modalBodyRef.current
    if (!store || !body) return
    const position = ready ? read(body) : undefined
    if (doc.kind === 'file') {
      const target = range ? { ...doc, startLine: range.start, endLine: range.end } : doc
      store.actions.openFilePreview({ ...target, mode: 'pinned', position })
    } else {
      store.actions.openArtifactPreview({ ...doc, siblings, mode: 'pinned', position })
    }
  }
  const index = doc.kind === 'artifact' ? siblings?.indexOf(doc.artifactId) ?? -1 : -1
  const move = (delta: number) => {
    const artifactId = siblings?.[index + delta]
    if (!store || !artifactId || index < 0) return
    store.actions.openArtifactPreview({ artifactId, conversationId: doc.conversationId, siblings, ...(modal ? {} : { mode: 'preview' }) })
  }
  const jumpToHeading = (heading: number) => {
    reading.beginNavigation()
    preview.jumpToMarkdownHeading(heading)
  }
  return { pin, wrapped, toggleWrap, zoom, rememberZoom, rememberPlayback, setView, jumpToHeading, contentRef, managesScroll, index, count: siblings?.length ?? 0, move }
}
