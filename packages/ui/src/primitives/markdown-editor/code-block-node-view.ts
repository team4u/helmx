/**
 * Unified `code_block` NodeView for the Headless Milkdown runtime (`StandardCodeBlock` visual grammar:
 * 26px sticky header with searchable language trigger, line-wrap toggle, copy confirmation, and a
 * host-provided preview container that hides the source until the selection enters the block).
 *
 * Why a separate module: it is the only consumer of `copyToClipboard` and the inline SVG icon helper,
 * and must stay reachable solely through `./runtime.ts` so `@milkdown/prose/*` never leaks into the
 * eagerly loaded editor shell.
 */
import type { Node as ProseNode } from '@milkdown/prose/model'
import { type EditorState, Selection, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { copyToClipboard } from '../../clipboard.js'
import type { CodeBlockLabels, CodeBlockPreviewSlot, CodeLanguagePickerRequest } from './types.js'

let codePreviewSlotSeq = 0

const SVG_NS = 'http://www.w3.org/2000/svg'

function createVectorIcon(
  ownerDocument: Document,
  size: number,
  paths: ReadonlyArray<Record<string, string>>,
): SVGSVGElement {
  const svg = ownerDocument.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.75')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const spec of paths) {
    const tag = spec.tag ?? 'path'
    const el = ownerDocument.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(spec)) {
      if (k !== 'tag') el.setAttribute(k, v)
    }
    svg.appendChild(el)
  }
  return svg
}

export interface CodeBlockNodeViewController {
  syncState: () => void
  syncSelection: (state: EditorState) => void
  destroy: () => void
}

function normalizeCodeFenceLanguage(rawLanguage: string): string {
  return rawLanguage.trim().toLowerCase().split(/\s+/)[0] ?? ''
}

function isSelectionTouchingRange(state: EditorState, blockPos: number, blockNodeSize: number): boolean {
  const contentStart = blockPos + 1
  const contentEnd = blockPos + blockNodeSize - 1
  const { from, to } = state.selection
  return from <= contentEnd && to >= contentStart
}

export function createCodeBlockNodeView(params: {
  initialNode: ProseNode
  view: EditorView
  getPos: (() => number | undefined) | boolean
  ownerDocument: Document
  isEditable: () => boolean
  getLabels: () => CodeBlockLabels
  hasPreview: (language: string) => boolean
  upsertPreviewSlot: (slot: CodeBlockPreviewSlot) => void
  removePreviewSlot: (slotId: string) => void
  onRequestLanguagePicker?: (req: CodeLanguagePickerRequest) => void
  onRegisterController: (ctrl: CodeBlockNodeViewController) => () => void
}) {
  const {
    ownerDocument,
    view,
    isEditable,
    getLabels,
    hasPreview,
    upsertPreviewSlot,
    removePreviewSlot,
    onRequestLanguagePicker,
  } = params
  const slotId = `helmx-md-preview-${++codePreviewSlotSeq}`
  let currentNode = params.initialNode
  let currentLanguage =
    typeof currentNode.attrs.language === 'string' ? currentNode.attrs.language : ''
  let normalizedLanguage = normalizeCodeFenceLanguage(currentLanguage)
  let previewable = normalizedLanguage !== '' && hasPreview(normalizedLanguage)

  const resolvePos = (): number | undefined =>
    typeof params.getPos === 'function' ? params.getPos() : undefined

  const initialPos = resolvePos()
  const initiallyInside =
    initialPos !== undefined && view.state?.selection
      ? isSelectionTouchingRange(view.state, initialPos, currentNode.nodeSize)
      : false

  let editExpanded =
    !previewable || currentNode.textContent.trim() === '' || initiallyInside
  let wrapped = false
  let copied = false
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null
  let destroyed = false

  const wrapEl = ownerDocument.createElement('div')
  wrapEl.className = 'helmx-md-codeblock'

  const headerEl = ownerDocument.createElement('div')
  headerEl.className = 'helmx-md-codeblock-header'
  headerEl.setAttribute('contenteditable', 'false')

  const langBtn = ownerDocument.createElement('button')
  langBtn.type = 'button'
  langBtn.className = 'helmx-md-codeblock-lang-btn'

  const langTextEl = ownerDocument.createElement('span')
  langTextEl.className = 'helmx-md-codeblock-lang-text'
  langTextEl.textContent = currentLanguage === '' ? 'text' : currentLanguage

  const chevronSvg = createVectorIcon(ownerDocument, 11, [{ d: 'm6 9 6 6 6-6' }])
  langBtn.append(langTextEl, chevronSvg)

  const actionsEl = ownerDocument.createElement('div')
  actionsEl.className = 'helmx-md-codeblock-actions'

  const modeBtn = ownerDocument.createElement('button')
  modeBtn.type = 'button'
  modeBtn.className = 'helmx-md-codeblock-mode-btn helmx-md-codeblock-mode-btn--hidden'

  const wrapBtn = ownerDocument.createElement('button')
  wrapBtn.type = 'button'
  wrapBtn.className = 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn'
  wrapBtn.setAttribute('aria-pressed', 'false')
  wrapBtn.appendChild(
    createVectorIcon(ownerDocument, 12, [
      { tag: 'line', x1: '3', y1: '6', x2: '21', y2: '6' },
      { d: 'M3 12h15a3 3 0 1 1 0 6h-4' },
      { tag: 'polyline', points: '16 16 14 18 16 20' },
      { tag: 'line', x1: '3', y1: '18', x2: '10', y2: '18' },
    ]),
  )

  const copyBtn = ownerDocument.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'

  const renderCopyIcon = (isCopied: boolean): void => {
    const icon = isCopied
      ? createVectorIcon(ownerDocument, 12, [{ tag: 'polyline', points: '20 6 9 17 4 12' }])
      : createVectorIcon(ownerDocument, 12, [
          { tag: 'rect', width: '14', height: '14', x: '8', y: '8', rx: '2', ry: '2' },
          { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' },
        ])
    copyBtn.replaceChildren(icon)
  }
  renderCopyIcon(false)

  actionsEl.append(modeBtn, wrapBtn, copyBtn)
  headerEl.append(langBtn, actionsEl)

  const preEl = ownerDocument.createElement('pre')
  preEl.className = 'helmx-md-codeblock-pre'

  const codeEl = ownerDocument.createElement('code')
  codeEl.className = 'helmx-md-codeblock-code'
  preEl.appendChild(codeEl)

  const previewContainerEl = ownerDocument.createElement('div')
  previewContainerEl.className = 'helmx-md-code-preview helmx-md-code-preview--hidden'
  previewContainerEl.setAttribute('contenteditable', 'false')

  wrapEl.append(headerEl, preEl, previewContainerEl)

  const syncDomAndPreview = (): void => {
    if (destroyed) return
    normalizedLanguage = normalizeCodeFenceLanguage(currentLanguage)
    const nextPreviewable = normalizedLanguage !== '' && hasPreview(normalizedLanguage)
    if (nextPreviewable !== previewable) {
      previewable = nextPreviewable
      if (previewable) {
        const posNow = resolvePos()
        const insideNow =
          posNow !== undefined && view.state?.selection
            ? isSelectionTouchingRange(view.state, posNow, currentNode.nodeSize)
            : false
        editExpanded = currentNode.textContent.trim() === '' || insideNow
      } else {
        editExpanded = true
      }
    }

    const labels = getLabels()
    const editableNow = isEditable()
    langBtn.disabled = !editableNow
    langBtn.setAttribute('aria-label', labels.selectLanguage)
    langBtn.title = labels.selectLanguage

    const isCollapsedPreviewOnly = previewable && !editExpanded

    if (previewable) {
      modeBtn.className = 'helmx-md-codeblock-mode-btn'
      modeBtn.textContent = editExpanded ? labels.collapseCode : labels.editCode
      modeBtn.setAttribute('aria-pressed', editExpanded ? 'true' : 'false')
      previewContainerEl.className = editExpanded
        ? 'helmx-md-code-preview helmx-md-code-preview--split'
        : 'helmx-md-code-preview'
      upsertPreviewSlot({
        id: slotId,
        container: previewContainerEl,
        language: normalizedLanguage,
        code: currentNode.textContent,
      })
    } else {
      modeBtn.className = 'helmx-md-codeblock-mode-btn helmx-md-codeblock-mode-btn--hidden'
      previewContainerEl.className = 'helmx-md-code-preview helmx-md-code-preview--hidden'
      removePreviewSlot(slotId)
    }

    if (isCollapsedPreviewOnly) {
      preEl.className = 'helmx-md-codeblock-pre helmx-md-codeblock-pre--collapsed'
      wrapBtn.className =
        'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn helmx-md-codeblock-wrap-btn--hidden'
    } else {
      preEl.className = wrapped
        ? 'helmx-md-codeblock-pre helmx-md-codeblock-pre--wrap'
        : 'helmx-md-codeblock-pre'
      wrapBtn.className = 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn'
    }

    const wrapLabel = wrapped ? labels.disableWrap : labels.enableWrap
    wrapBtn.setAttribute('aria-label', wrapLabel)
    wrapBtn.title = wrapLabel
    wrapBtn.setAttribute('aria-pressed', wrapped ? 'true' : 'false')

    const copyLabel = copied ? labels.copied : labels.copy
    copyBtn.setAttribute('aria-label', copyLabel)
    copyBtn.title = copyLabel
    if (copied) copyBtn.setAttribute('data-copied', 'true')
    else copyBtn.removeAttribute('data-copied')
  }

  const focusInsideBlock = (): void => {
    const pos = resolvePos()
    if (pos === undefined) return
    const targetOffset = Math.min(view.state.doc.content.size, pos + currentNode.nodeSize - 1)
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, targetOffset)))
    view.focus()
  }

  const moveSelectionOutsideBlockIfInside = (): void => {
    const pos = resolvePos()
    if (pos === undefined) return
    if (!isSelectionTouchingRange(view.state, pos, currentNode.nodeSize)) return
    const afterPos = pos + currentNode.nodeSize
    if (afterPos < view.state.doc.content.size) {
      const nextSel = Selection.near(view.state.doc.resolve(afterPos), 1)
      if (!isSelectionTouchingRange(view.state.apply(view.state.tr.setSelection(nextSel)), pos, currentNode.nodeSize)) {
        view.dispatch(view.state.tr.setSelection(nextSel))
        return
      }
    }
    if (pos > 0) {
      const prevSel = Selection.near(view.state.doc.resolve(pos), -1)
      view.dispatch(view.state.tr.setSelection(prevSel))
    }
  }

  syncDomAndPreview()

  langBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  langBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed || !isEditable()) return
    onRequestLanguagePicker?.({
      anchorEl: langBtn,
      pos: resolvePos(),
      language: currentLanguage,
    })
  })

  modeBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  modeBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed || !previewable) return
    if (editExpanded) {
      moveSelectionOutsideBlockIfInside()
      editExpanded = false
      syncDomAndPreview()
    } else {
      editExpanded = true
      syncDomAndPreview()
      if (isEditable()) {
        focusInsideBlock()
      }
    }
  })

  previewContainerEl.addEventListener('click', (event) => {
    if (destroyed || !previewable || editExpanded || !isEditable()) return
    const target = event.target
    if (target instanceof Element && target.closest('button, a, input, select, textarea') !== null) {
      return
    }
    event.preventDefault()
    editExpanded = true
    syncDomAndPreview()
    focusInsideBlock()
  })

  wrapBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  wrapBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed) return
    wrapped = !wrapped
    syncDomAndPreview()
  })

  copyBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  copyBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed) return
    void copyToClipboard(currentNode.textContent).then(() => {
      if (destroyed) return
      copied = true
      renderCopyIcon(true)
      syncDomAndPreview()
      if (copyResetTimer !== null) clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null
        if (destroyed) return
        copied = false
        renderCopyIcon(false)
        syncDomAndPreview()
      }, 1500)
    })
  })

  const destroyController = (): void => {
    if (destroyed) return
    destroyed = true
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer)
      copyResetTimer = null
    }
    removePreviewSlot(slotId)
    unregister()
  }

  const unregister = params.onRegisterController({
    syncState: syncDomAndPreview,
    syncSelection(nextState: EditorState) {
      if (destroyed || !previewable || editExpanded) return
      const pos = resolvePos()
      if (pos !== undefined && isSelectionTouchingRange(nextState, pos, currentNode.nodeSize)) {
        editExpanded = true
        syncDomAndPreview()
      }
    },
    destroy: destroyController,
  })

  return {
    dom: wrapEl,
    contentDOM: codeEl,
    update(updatedNode: ProseNode): boolean {
      if (updatedNode.type !== currentNode.type) return false
      const prevCode = currentNode.textContent
      currentNode = updatedNode
      const nextLanguage =
        typeof updatedNode.attrs.language === 'string' ? updatedNode.attrs.language : ''
      const langChanged = nextLanguage !== currentLanguage
      if (langChanged) {
        currentLanguage = nextLanguage
        langTextEl.textContent = currentLanguage === '' ? 'text' : currentLanguage
      }
      if (langChanged || updatedNode.textContent !== prevCode) {
        syncDomAndPreview()
      }
      return true
    },
    stopEvent(event: Event): boolean {
      return (
        event.target instanceof Node &&
        (headerEl.contains(event.target) || previewContainerEl.contains(event.target))
      )
    },
    ignoreMutation(mutation: { target: Node }): boolean {
      return !codeEl.contains(mutation.target)
    },
    destroy(): void {
      destroyController()
    },
  }
}
