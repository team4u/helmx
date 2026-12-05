/**
 * `image` NodeView for the Headless Milkdown runtime: external `http://` / `https://` / `data:` /
 * `blob:` / `//` sources render directly; every other `src` goes through the host's `resolveImageSrc`
 * so vault / attachment URLs load behind an `AbortSignal` with dispose hand-off.
 *
 * Why a separate module: `file:` and non-allowlisted resolved URLs must never become `<img src>` (a
 * placeholder chip keeps `data-raw-src` so the Markdown round-trip stays lossless), and
 * `@milkdown/prose` types must stay reachable only through `./runtime.ts`.
 */
import type { Node as ProseNode } from '@milkdown/prose/model'
import type { MarkdownEditorResolvedImage } from './types.js'

function isDirectExternalImageSrc(src: string): boolean {
  const trimmed = src.trim()
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('//')
  )
}

function isSafeResolvedImageUrl(url: string): boolean {
  const trimmed = url.trim()
  return (
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:image/')
  )
}

export function createResolvedImageNodeView(
  initialNode: ProseNode,
  ownerDocument: Document,
  resolveImageSrc: (src: string, signal: AbortSignal) => Promise<MarkdownEditorResolvedImage | null>,
  onRegisterCleanup?: (cleanup: () => void) => () => void,
) {
  const wrap = ownerDocument.createElement('span')
  wrap.className = 'helmx-md-image-wrap'

  let currentNode = initialNode
  let currentSrc = typeof initialNode.attrs.src === 'string' ? initialNode.attrs.src : ''
  let nodeDestroyed = false
  let activeAbort: AbortController | null = null
  let activeDispose: (() => void) | null = null
  let loadSeq = 0
  let unregisterCleanup: (() => void) | null = null

  const releaseActive = (): void => {
    activeAbort?.abort()
    activeAbort = null
    if (activeDispose !== null) {
      const fn = activeDispose
      activeDispose = null
      try {
        fn()
      } catch {
        // Ignore teardown errors from image cache release.
      }
    }
  }

  const destroyNodeView = (): void => {
    if (nodeDestroyed) return
    nodeDestroyed = true
    loadSeq += 1
    unregisterCleanup?.()
    unregisterCleanup = null
    releaseActive()
  }

  if (onRegisterCleanup !== undefined) {
    unregisterCleanup = onRegisterCleanup(destroyNodeView)
  }

  const renderPlaceholder = (altText: string, rawSrc: string): void => {
    const chip = ownerDocument.createElement('span')
    chip.className = 'helmx-md-image-placeholder'
    chip.textContent = altText || rawSrc || 'image'
    chip.setAttribute('data-raw-src', rawSrc)
    wrap.replaceChildren(chip)
  }

  const renderImg = (resolvedUrl: string, rawSrc: string, altText: string, titleText: string): void => {
    const img = ownerDocument.createElement('img')
    img.className = 'helmx-md-image'
    img.src = resolvedUrl
    img.alt = altText
    if (titleText !== '') img.title = titleText
    img.setAttribute('data-raw-src', rawSrc)
    img.addEventListener('error', () => {
      if (!nodeDestroyed) {
        renderPlaceholder(altText, rawSrc)
      }
    })
    wrap.replaceChildren(img)
  }

  const loadSrc = (node: ProseNode): void => {
    releaseActive()
    loadSeq += 1
    const seq = loadSeq
    const rawSrc = typeof node.attrs.src === 'string' ? node.attrs.src : ''
    const altText = typeof node.attrs.alt === 'string' ? node.attrs.alt : ''
    const titleText = typeof node.attrs.title === 'string' ? node.attrs.title : ''
    currentSrc = rawSrc

    if (rawSrc.trim() === '') {
      renderPlaceholder(altText, rawSrc)
      return
    }
    if (isDirectExternalImageSrc(rawSrc)) {
      renderImg(rawSrc, rawSrc, altText, titleText)
      return
    }
    if (/^file:/i.test(rawSrc.trim())) {
      renderPlaceholder(altText, rawSrc)
      return
    }

    renderPlaceholder(altText, rawSrc)
    const controller = new AbortController()
    activeAbort = controller

    void resolveImageSrc(rawSrc, controller.signal)
      .then((resolved) => {
        if (nodeDestroyed || controller.signal.aborted || seq !== loadSeq) {
          resolved?.dispose?.()
          return
        }
        if (resolved === null || !isSafeResolvedImageUrl(resolved.url)) {
          resolved?.dispose?.()
          renderPlaceholder(altText, rawSrc)
          return
        }
        activeDispose = resolved.dispose ?? null
        const latestAlt = typeof currentNode.attrs.alt === 'string' ? currentNode.attrs.alt : altText
        const latestTitle = typeof currentNode.attrs.title === 'string' ? currentNode.attrs.title : titleText
        renderImg(resolved.url, rawSrc, latestAlt, latestTitle)
      })
      .catch(() => {
        if (!nodeDestroyed && seq === loadSeq) {
          renderPlaceholder(altText, rawSrc)
        }
      })
  }

  loadSrc(initialNode)

  return {
    dom: wrap,
    update(updatedNode: ProseNode): boolean {
      if (updatedNode.type !== currentNode.type) return false
      currentNode = updatedNode
      const nextSrc = typeof updatedNode.attrs.src === 'string' ? updatedNode.attrs.src : ''
      const nextAlt = typeof updatedNode.attrs.alt === 'string' ? updatedNode.attrs.alt : ''
      const nextTitle = typeof updatedNode.attrs.title === 'string' ? updatedNode.attrs.title : ''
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
        if (chip !== null) {
          chip.textContent = nextAlt || nextSrc || 'image'
        }
      }
      return true
    },
    destroy(): void {
      destroyNodeView()
    },
  }
}
