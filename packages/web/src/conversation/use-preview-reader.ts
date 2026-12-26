import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ZoomPanOffset } from '@helmx/ui'
import { previewSurfaceKey, type PreviewPosition } from '../lib/preview-model.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import type { PreviewControllerState } from './preview-blob-hooks.js'
import type { HtmlPreviewState } from './use-html-preview.js'
import type { CodeLineRange } from './syntax-code-model.js'

// Preserve the first visible source block when the move to a narrower pane reflows text.
function visibleAnchor(body: HTMLElement): PreviewPosition['anchor'] {
  const top = body.getBoundingClientRect().top
  const attr = body.querySelector('.artifact-markdown-preview') ? 'data-md-start-line' : 'data-line'
  const blocks = body.querySelectorAll<HTMLElement>(`[${attr}]`)
  let low = 0, high = blocks.length
  while (low < high) {
    const index = (low + high) >>> 1
    if (blocks[index]!.getBoundingClientRect().bottom <= top) low = index + 1
    else high = index
  }
  const block = blocks[low]
  if (!block) return undefined
  return { selector: `[${attr}="${block.getAttribute(attr)}"]`, offset: block.getBoundingClientRect().top - top }
}

export function usePreviewReader(modal: boolean, active: boolean, preview: PreviewControllerState, html: HtmlPreviewState | undefined, range?: CodeLineRange, restoreRange?: (range: CodeLineRange | null) => void) {
  const doc = preview.document
  const store = useHelmxExternalStore()
  const memory = store?.previews
  const key = previewSurfaceKey(doc, modal)
  const siblings = useHelmxSelector(() => memory?.group(key), () => undefined)
  const transfer = useHelmxSelector(() => memory?.pending(key), () => undefined)
  const [wrapped, setWrapped] = useState(false)
  const [zoom, setZoom] = useState<{ scale: number; offset: ZoomPanOffset }>({ scale: 1, offset: { x: 0, y: 0 } })
  const [readerKey, setReaderKey] = useState(key)
  if (readerKey !== key) {
    setReaderKey(key)
    setWrapped(false)
    setZoom({ scale: 1, offset: { x: 0, y: 0 } })
  }
  const archive = preview.html === 'zip' ? html : undefined
  const ready = preview.state.phase === 'loaded' && preview.textState !== 'decoding' && (!archive || !!archive.path || archive.invalidArchive)
  const read = useStableCallback((body: HTMLElement): PreviewPosition => ({
    view: preview.view, wrapped, range, ...zoom, archivePage: archive?.path,
    top: body.scrollTop, left: body.querySelector('.preview-modal-code pre')?.scrollLeft ?? 0,
    anchor: visibleAnchor(body), time: body.querySelector<HTMLMediaElement>('video,audio')?.currentTime,
  }))
  const restored = useRef<string | null>(null)
  const pending = useRef<{ key: string; position: PreviewPosition } | undefined>(undefined)
  useLayoutEffect(() => {
    if (!ready || !active || (restored.current === key && !transfer)) return
    restored.current = key
    // An explicit hand-off also applies when reusing a parked viewer or an open tab.
    const position = transfer ? memory?.take(key) : modal ? memory?.position(key) : undefined
    if (!position) return
    pending.current = { key, position }
    if (transfer && html?.running) html.toggleRunning()
    if (position.archivePage && archive?.pages.includes(position.archivePage)) archive.setPath(position.archivePage)
    preview.setView(position.view)
    setWrapped(position.wrapped)
    restoreRange?.(position.range ?? null)
    setZoom({ scale: position.scale, offset: position.offset })
  }, [ready, active, key, transfer, memory, modal, preview.setView, restoreRange, archive, html])
  useEffect(() => {
    const position = pending.current?.key === key ? pending.current.position : undefined
    const body = preview.modalBodyRef.current
    if (!position || !body || !ready || preview.view !== position.view || wrapped !== position.wrapped) return
    pending.current = undefined
    const block = position.anchor && body.querySelector(position.anchor.selector)
    body.scrollTop = block && position.anchor
      ? body.scrollTop + block.getBoundingClientRect().top - body.getBoundingClientRect().top - position.anchor.offset
      : position.top
    const pre = body.querySelector('.preview-modal-code pre')
    if (pre) pre.scrollLeft = position.left
    preview.refreshMarkdownReadingPosition()
    const media = body.querySelector<HTMLMediaElement>('video,audio')
    if (media && position.time !== undefined) {
      const time = position.time
      if (media.readyState > 0) media.currentTime = time
      else media.addEventListener('loadedmetadata', () => { media.currentTime = time }, { once: true })
    }
  })
  useLayoutEffect(() => {
    const body = preview.modalBodyRef.current
    if (!modal || !ready || !body || !memory) return
    return () => { memory.save(key, read(body)) }
  }, [key, modal, ready, memory, read, preview.modalBodyRef])

  const pin = () => {
    const body = preview.modalBodyRef.current
    if (!store || !body) return
    const position = ready ? read(body) : undefined
    if (doc.kind === 'workspace-file') {
      const target = range ? { ...doc, startLine: range.start, endLine: range.end } : doc
      store.actions.openFilePreview({ ...target, mode: 'pinned', position })
    } else {
      store.actions.openArtifactPreview({ ...doc, siblings, mode: 'pinned', position })
    }
  }
  const index = doc.kind === 'artifact-preview' ? siblings?.indexOf(doc.artifactId) ?? -1 : -1
  const move = (delta: number) => {
    const artifactId = siblings?.[index + delta]
    if (!store || !artifactId || index < 0) return
    store.actions.openArtifactPreview({ artifactId, conversationId: doc.conversationId, siblings, ...(modal ? {} : { mode: 'preview' }) })
  }
  return { pin, wrapped, setWrapped, zoom, setZoom, index, count: siblings?.length ?? 0, move }
}
