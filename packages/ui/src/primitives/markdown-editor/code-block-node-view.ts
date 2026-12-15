/**
 * Unified `code_block` NodeView for the Headless Milkdown runtime.
 */
import type { Node as ProseNode } from '@milkdown/prose/model'
import { type EditorState, Selection, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { copyToClipboard } from '../../clipboard.js'
import type { CodeBlockLabels, CodeBlockPreviewSlot, CodeLanguagePickerRequest } from './types.js'

let codePreviewSlotSeq = 0
const SVG_NS = 'http://www.w3.org/2000/svg'

const ICONS = {
  wrap: [
    { tag: 'line', x1: '3', y1: '6', x2: '21', y2: '6' },
    { d: 'M3 12h15a3 3 0 1 1 0 6h-4' },
    { tag: 'polyline', points: '16 16 14 18 16 20' },
    { tag: 'line', x1: '3', y1: '18', x2: '10', y2: '18' },
  ],
  copy: [
    { tag: 'rect', width: '14', height: '14', x: '8', y: '8', rx: '2', ry: '2' },
    { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' },
  ],
  check: [{ tag: 'polyline', points: '20 6 9 17 4 12' }],
  chevron: [{ d: 'm6 9 6 6 6-6' }],
} as const

function createVectorIcon(doc: Document, size: number, paths: ReadonlyArray<Record<string, string>>): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  const base = { width: String(size), height: String(size), viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }
  for (const [k, v] of Object.entries(base)) svg.setAttribute(k, v)
  for (const spec of paths) {
    const el = doc.createElementNS(SVG_NS, spec.tag ?? 'path')
    for (const [k, v] of Object.entries(spec)) if (k !== 'tag') el.setAttribute(k, v)
    svg.appendChild(el)
  }
  return svg
}

function makeEl<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string, attrs?: Record<string, string>): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag)
  el.className = className
  if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  return el
}

function bindButton(btn: HTMLButtonElement, onClick: () => void): void {
  btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation() })
  btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick() })
}

export interface CodeBlockNodeViewController {
  syncState: () => void
  syncSelection: (state: EditorState) => void
  destroy: () => void
}

const normalizeLang = (raw: string): string => raw.trim().toLowerCase().split(/\s+/)[0] ?? ''
const isSelectionTouching = (state: EditorState, pos: number, size: number): boolean =>
  state.selection.from <= pos + size - 1 && state.selection.to >= pos + 1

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
  const { ownerDocument: doc, view, isEditable, getLabels, hasPreview, upsertPreviewSlot, removePreviewSlot, onRequestLanguagePicker } = params
  const slotId = `helmx-md-preview-${++codePreviewSlotSeq}`
  const resolvePos = (): number | undefined => (typeof params.getPos === 'function' ? params.getPos() : undefined)

  let currentNode = params.initialNode
  let currentLanguage = typeof currentNode.attrs.language === 'string' ? currentNode.attrs.language : ''
  let normalizedLanguage = normalizeLang(currentLanguage)
  let previewable = normalizedLanguage !== '' && hasPreview(normalizedLanguage)

  const isCursorInside = (state: EditorState | undefined): boolean => {
    const pos = resolvePos()
    return pos !== undefined && state?.selection !== undefined ? isSelectionTouching(state, pos, currentNode.nodeSize) : false
  }

  let editExpanded = !previewable || currentNode.textContent.trim() === '' || isCursorInside(view.state)
  let wrapped = false
  let copied = false
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null
  let destroyed = false

  const wrapEl = makeEl(doc, 'div', 'helmx-md-codeblock')
  const headerEl = makeEl(doc, 'div', 'helmx-md-codeblock-header', { contenteditable: 'false' })
  const langBtn = makeEl(doc, 'button', 'helmx-md-codeblock-lang-btn', { type: 'button' })
  const langTextEl = makeEl(doc, 'span', 'helmx-md-codeblock-lang-text')
  langTextEl.textContent = currentLanguage || 'text'
  langBtn.append(langTextEl, createVectorIcon(doc, 11, ICONS.chevron))

  const actionsEl = makeEl(doc, 'div', 'helmx-md-codeblock-actions')
  const modeBtn = makeEl(doc, 'button', 'helmx-md-codeblock-mode-btn helmx-md-codeblock-mode-btn--hidden', { type: 'button' })
  const wrapBtn = makeEl(doc, 'button', 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn', { type: 'button', 'aria-pressed': 'false' })
  wrapBtn.appendChild(createVectorIcon(doc, 12, ICONS.wrap))
  const copyBtn = makeEl(doc, 'button', 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn', { type: 'button' })
  const renderCopyIcon = (ok: boolean): void => copyBtn.replaceChildren(createVectorIcon(doc, 12, ok ? ICONS.check : ICONS.copy))
  renderCopyIcon(false)
  actionsEl.append(modeBtn, wrapBtn, copyBtn)
  headerEl.append(langBtn, actionsEl)

  const preEl = makeEl(doc, 'pre', 'helmx-md-codeblock-pre')
  const codeEl = makeEl(doc, 'code', 'helmx-md-codeblock-code')
  preEl.appendChild(codeEl)
  const previewEl = makeEl(doc, 'div', 'helmx-md-code-preview helmx-md-code-preview--hidden', { contenteditable: 'false' })
  wrapEl.append(headerEl, preEl, previewEl)

  const syncDomAndPreview = (): void => {
    if (destroyed) return
    normalizedLanguage = normalizeLang(currentLanguage)
    const nextPreviewable = normalizedLanguage !== '' && hasPreview(normalizedLanguage)
    if (nextPreviewable !== previewable) {
      previewable = nextPreviewable
      editExpanded = !previewable || currentNode.textContent.trim() === '' || isCursorInside(view.state)
    }
    const labels = getLabels()
    langBtn.disabled = !isEditable()
    langBtn.setAttribute('aria-label', labels.selectLanguage)
    langBtn.title = labels.selectLanguage

    if (previewable) {
      modeBtn.className = 'helmx-md-codeblock-mode-btn'
      modeBtn.textContent = editExpanded ? labels.collapseCode : labels.editCode
      modeBtn.setAttribute('aria-pressed', String(editExpanded))
      previewEl.className = editExpanded ? 'helmx-md-code-preview helmx-md-code-preview--split' : 'helmx-md-code-preview'
      upsertPreviewSlot({ id: slotId, container: previewEl, language: normalizedLanguage, code: currentNode.textContent })
    } else {
      modeBtn.className = 'helmx-md-codeblock-mode-btn helmx-md-codeblock-mode-btn--hidden'
      previewEl.className = 'helmx-md-code-preview helmx-md-code-preview--hidden'
      removePreviewSlot(slotId)
    }

    const collapsed = previewable && !editExpanded
    preEl.className = collapsed ? 'helmx-md-codeblock-pre helmx-md-codeblock-pre--collapsed' : wrapped ? 'helmx-md-codeblock-pre helmx-md-codeblock-pre--wrap' : 'helmx-md-codeblock-pre'
    wrapBtn.className = collapsed ? 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn helmx-md-codeblock-wrap-btn--hidden' : 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn'
    const wrapLabel = wrapped ? labels.disableWrap : labels.enableWrap
    wrapBtn.setAttribute('aria-label', wrapLabel); wrapBtn.title = wrapLabel; wrapBtn.setAttribute('aria-pressed', String(wrapped))
    const copyLabel = copied ? labels.copied : labels.copy
    copyBtn.setAttribute('aria-label', copyLabel); copyBtn.title = copyLabel
    if (copied) copyBtn.setAttribute('data-copied', 'true')
    else copyBtn.removeAttribute('data-copied')
  }

  const focusInsideBlock = (): void => {
    const pos = resolvePos()
    if (pos === undefined) return
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, Math.min(view.state.doc.content.size, pos + currentNode.nodeSize - 1))))
    view.focus()
  }

  const moveSelectionOutsideIfInside = (): void => {
    const pos = resolvePos()
    if (pos === undefined || !isSelectionTouching(view.state, pos, currentNode.nodeSize)) return
    const afterPos = pos + currentNode.nodeSize
    if (afterPos < view.state.doc.content.size) {
      const nextSel = Selection.near(view.state.doc.resolve(afterPos), 1)
      if (!isSelectionTouching(view.state.apply(view.state.tr.setSelection(nextSel)), pos, currentNode.nodeSize)) {
        view.dispatch(view.state.tr.setSelection(nextSel))
        return
      }
    }
    if (pos > 0) view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(pos), -1)))
  }

  syncDomAndPreview()

  bindButton(langBtn, () => { if (!destroyed && isEditable()) onRequestLanguagePicker?.({ anchorEl: langBtn, pos: resolvePos(), language: currentLanguage }) })
  bindButton(modeBtn, () => {
    if (destroyed || !previewable) return
    if (editExpanded) { moveSelectionOutsideIfInside(); editExpanded = false; syncDomAndPreview() }
    else { editExpanded = true; syncDomAndPreview(); if (isEditable()) focusInsideBlock() }
  })
  previewEl.addEventListener('click', (event) => {
    if (destroyed || !previewable || editExpanded || !isEditable()) return
    if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea') !== null) return
    event.preventDefault(); editExpanded = true; syncDomAndPreview(); focusInsideBlock()
  })
  bindButton(wrapBtn, () => { if (!destroyed) { wrapped = !wrapped; syncDomAndPreview() } })
  bindButton(copyBtn, () => {
    if (destroyed) return
    void copyToClipboard(currentNode.textContent).then(() => {
      if (destroyed) return
      copied = true; renderCopyIcon(true); syncDomAndPreview()
      if (copyResetTimer !== null) clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null
        if (!destroyed) { copied = false; renderCopyIcon(false); syncDomAndPreview() }
      }, 1500)
    })
  })

  const destroyController = (): void => {
    if (destroyed) return
    destroyed = true
    if (copyResetTimer !== null) { clearTimeout(copyResetTimer); copyResetTimer = null }
    removePreviewSlot(slotId)
    unregister()
  }

  const unregister = params.onRegisterController({
    syncState: syncDomAndPreview,
    syncSelection(nextState: EditorState) {
      if (!destroyed && previewable && !editExpanded && isCursorInside(nextState)) { editExpanded = true; syncDomAndPreview() }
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
      const nextLang = typeof updatedNode.attrs.language === 'string' ? updatedNode.attrs.language : ''
      const langChanged = nextLang !== currentLanguage
      if (langChanged) { currentLanguage = nextLang; langTextEl.textContent = currentLanguage || 'text' }
      if (langChanged || updatedNode.textContent !== prevCode) syncDomAndPreview()
      return true
    },
    stopEvent: (event: Event): boolean => event.target instanceof Node && (headerEl.contains(event.target) || previewEl.contains(event.target)),
    ignoreMutation: (mutation: { target: Node }): boolean => !codeEl.contains(mutation.target),
    destroy: destroyController,
  }
}
