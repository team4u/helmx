/**
 * `image` NodeView for the Headless Milkdown runtime: external `http(s):`/`data:`/`blob:`/`//`
 * sources render directly; other paths go through `resolveImageSrc` behind an `AbortSignal`.
 * Unsafe schemes (`file:`) fall back to a placeholder chip with `data-raw-src` for lossless round-trip.
 */
import type { Node as ProseNode } from '@milkdown/prose/model'
import type { MarkdownEditorResolvedImage } from './types.js'

const DIRECT_IMAGE_SRC_RE = /^(?:https?:\/\/|data:|blob:|\/\/)/
const SAFE_RESOLVED_URL_RE = /^(?:blob:|https?:\/\/|data:image\/)/
const attrStr = (node: ProseNode, key: string): string =>
  typeof node.attrs[key] === 'string' ? node.attrs[key] : ''

export function createResolvedImageNodeView(
  initialNode: ProseNode,
  ownerDocument: Document,
  resolveImageSrc: (src: string, signal: AbortSignal) => Promise<MarkdownEditorResolvedImage | null>,
  onRegisterCleanup?: (cleanup: () => void) => () => void,
) {
  const wrap = ownerDocument.createElement('span')
  wrap.className = 'helmx-md-image-wrap'

  let currentNode = initialNode
  let currentSrc = attrStr(initialNode, 'src')
  let destroyed = false
  let activeAbort: AbortController | null = null
  let activeDispose: (() => void) | null = null
  let loadSeq = 0
  let unregisterCleanup: (() => void) | null = null

  const releaseActive = (): void => {
    activeAbort?.abort()
    activeAbort = null
    const fn = activeDispose
    activeDispose = null
    try { fn?.() } catch { /* Ignore image cache dispose errors. */ }
  }

  const destroyNodeView = (): void => {
    if (destroyed) return
    destroyed = true
    loadSeq += 1
    unregisterCleanup?.()
    unregisterCleanup = null
    releaseActive()
  }

  if (onRegisterCleanup !== undefined) unregisterCleanup = onRegisterCleanup(destroyNodeView)

  const renderPlaceholder = (alt: string, rawSrc: string): void => {
    const chip = ownerDocument.createElement('span')
    chip.className = 'helmx-md-image-placeholder'
    chip.textContent = alt || rawSrc || 'image'
    chip.setAttribute('data-raw-src', rawSrc)
    wrap.replaceChildren(chip)
  }

  const renderImg = (url: string, rawSrc: string, alt: string, title: string): void => {
    const img = ownerDocument.createElement('img')
    img.className = 'helmx-md-image'
    img.src = url
    img.alt = alt
    if (title !== '') img.title = title
    img.setAttribute('data-raw-src', rawSrc)
    img.addEventListener('error', () => { if (!destroyed) renderPlaceholder(alt, rawSrc) })
    wrap.replaceChildren(img)
  }

  const loadSrc = (node: ProseNode): void => {
    releaseActive()
    const seq = ++loadSeq
    const rawSrc = attrStr(node, 'src')
    const alt = attrStr(node, 'alt')
    const title = attrStr(node, 'title')
    const trimmed = rawSrc.trim()
    currentSrc = rawSrc

    if (trimmed === '' || /^file:/i.test(trimmed)) {
      renderPlaceholder(alt, rawSrc)
      return
    }
    if (DIRECT_IMAGE_SRC_RE.test(trimmed)) {
      renderImg(rawSrc, rawSrc, alt, title)
      return
    }

    renderPlaceholder(alt, rawSrc)
    const controller = new AbortController()
    activeAbort = controller
    void resolveImageSrc(rawSrc, controller.signal)
      .then((resolved) => {
        if (destroyed || controller.signal.aborted || seq !== loadSeq) {
          resolved?.dispose?.()
          return
        }
        if (resolved === null || !SAFE_RESOLVED_URL_RE.test(resolved.url.trim())) {
          resolved?.dispose?.()
          renderPlaceholder(alt, rawSrc)
          return
        }
        activeDispose = resolved.dispose ?? null
        renderImg(resolved.url, rawSrc, attrStr(currentNode, 'alt') || alt, attrStr(currentNode, 'title') || title)
      })
      .catch(() => { if (!destroyed && seq === loadSeq) renderPlaceholder(alt, rawSrc) })
  }

  loadSrc(initialNode)

  return {
    dom: wrap,
    update(updatedNode: ProseNode): boolean {
      if (updatedNode.type !== currentNode.type) return false
      currentNode = updatedNode
      const nextSrc = attrStr(updatedNode, 'src')
      const nextAlt = attrStr(updatedNode, 'alt')
      const nextTitle = attrStr(updatedNode, 'title')
      if (nextSrc !== currentSrc) {
        loadSrc(updatedNode)
        return true
      }
      const img = wrap.querySelector('img')
      if (img !== null) {
        img.alt = nextAlt
        if (nextTitle !== '') img.title = nextTitle
        else img.removeAttribute('title')
      } else {
        const chip = wrap.querySelector('.helmx-md-image-placeholder')
        if (chip !== null) chip.textContent = nextAlt || nextSrc || 'image'
      }
      return true
    },
    destroy: destroyNodeView,
  }
}
