/**
 * Dynamically imported Headless Milkdown WYSIWYG Markdown runtime for `@helmx/ui`.
 * Sole lazy entry (`runtime-bridge.mjs` -> `import('./runtime.js')`) keeping `@milkdown/*` & `highlight.js` code-split.
 */
import { findTemplateSlotOccurrences } from '@helmx/protocol/browser'
import {
  Editor, commandsCtx, defaultValueCtx, editorViewCtx, editorViewOptionsCtx,
  parserCtx, remarkPluginsCtx, remarkStringifyOptionsCtx, rootCtx, schemaCtx, serializerCtx, type CmdKey,
} from '@milkdown/core'
import {
  blockquoteSchema, bulletListSchema, codeBlockSchema, commonmark, createCodeBlockCommand,
  hardbreakAttr, hardbreakSchema, imageSchema, insertHrCommand, linkSchema, listItemSchema,
  orderedListSchema, paragraphSchema, remarkPreserveEmptyLinePlugin, toggleEmphasisCommand,
  toggleInlineCodeCommand, toggleStrongCommand, wrapInBlockquoteCommand, wrapInBulletListCommand,
  wrapInHeadingCommand, wrapInOrderedListCommand,
} from '@milkdown/preset-commonmark'
import { addRowWithAlignment, extendListItemSchemaForTask, gfm, insertTableCommand, toggleStrikethroughCommand } from '@milkdown/preset-gfm'
import { history, redoCommand, undoCommand } from '@milkdown/plugin-history'
import { $prose } from '@milkdown/utils'
import { lift, setBlockType } from '@milkdown/prose/commands'
import { closeHistory } from '@milkdown/prose/history'
import { Fragment, Slice, type Mark, type MarkType, type Node as ProseNode, type ResolvedPos, type Schema } from '@milkdown/prose/model'
import { liftListItem } from '@milkdown/prose/schema-list'
import { type EditorState, NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@milkdown/prose/state'
import { addColumnAfter, addColumnBefore, deleteColumn, deleteRow, deleteTable as pmDeleteTable, isInTable, selectedRect } from '@milkdown/prose/tables'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view'
import type {
  CodeBlockLabels, CodeBlockPreviewSlot, GitHubAlertKind, GitHubAlertLabels, MarkdownControlAttributes,
  MarkdownEditorActiveState, MarkdownEditorCursorContext, MarkdownEditorFocusPoint,
  MarkdownEditorFocusPointOptions, MarkdownEditorLinkContext, MarkdownEditorRuntime,
  MarkdownEditorTableState, MarkdownFindMatchState, MarkdownFindQuery, MarkdownHardBreakStyle,
  MarkdownSetLinkOptions, MarkdownSetOptions, MarkdownTableAlignment,
  MarkdownWysiwygEditorInstance, MarkdownWysiwygEditorOptions,
} from './types.js'
import {
  findClosestMatchIndex, findLiteralRangesInText, stepMatchIndex, type TextMatchRange,
} from './find-replace.js'
import { createCodeBlockNodeView, type CodeBlockNodeViewController } from './code-block-node-view.js'
import { buildCodeBlockHighlightDecorations } from './code-highlight.js'
import { createResolvedImageNodeView } from './image-node-view.js'
import { isStrictModModifier } from './config.js'
import { resolveEditorKeyIntent } from './keymap.js'
import {
  hasSemanticRichHtml, isSingleHttpUrl, looksLikeMarkdownText, postProcessSerializedMarkdown,
  preProcessMarkdownForParse, remarkDisableRawHtml, restoreSlotsInMdast, type MdastLikeNode,
} from './round-trip.js'

const DEFAULT_CODE_BLOCK_LABELS: CodeBlockLabels = Object.freeze({
  enableWrap: 'Wrap lines', disableWrap: 'Disable line wrap', copy: 'Copy code', copied: 'Copied',
  editCode: 'Code', collapseCode: 'Preview', selectLanguage: 'Select code block language',
})
const DEFAULT_ALERT_LABELS: GitHubAlertLabels = Object.freeze({
  note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution',
})
const SVG_NS = 'http://www.w3.org/2000/svg'
const GITHUB_ALERT_ICON_PATHS: Readonly<Record<GitHubAlertKind, ReadonlyArray<Record<string, string>>>> = {
  note: [
    { tag: 'circle', cx: '12', cy: '12', r: '10' },
    { d: 'M12 16v-4' },
    { d: 'M12 8h.01' },
  ],
  tip: [
    { d: 'M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5' },
    { d: 'M9 18h6' },
    { d: 'M10 22h4' },
  ],
  important: [
    { d: 'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z' },
    { d: 'M12 15h.01' },
    { d: 'M12 7v4' },
  ],
  warning: [
    { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' },
    { d: 'M12 9v4' },
    { d: 'M12 17h.01' },
  ],
  caution: [
    { d: 'M12 16h.01' },
    { d: 'M12 8v4' },
    { d: 'M15.312 2a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586l-4.688-4.688A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2z' },
  ],
}
const alertLabelsEqual = (a: GitHubAlertLabels, b: GitHubAlertLabels): boolean =>
  a.note === b.note && a.tip === b.tip && a.important === b.important && a.warning === b.warning && a.caution === b.caution
const REMARK_STRINGIFY_OPTIONS = { bullet: '-' as const, emphasis: '*' as const, strong: '*' as const, fences: true, listItemIndent: 'one' as const, rule: '-' as const }
const STRUCTURED_BLOCK_NODE_NAMES = new Set(['list_item', 'blockquote', 'code_block', 'table', 'table_row', 'table_cell', 'table_header'])
const LIST_NODE_NAMES = new Set(['bullet_list', 'ordered_list'])
const WRAPPING_DELIMITERS: ReadonlyMap<string, string> = new Map([
  ['(', ')'], ['[', ']'], ['{', '}'], ['"', '"'], ["'", "'"], ['（', '）'], ['【', '】'], ['“', '”'], ['‘', '’'], ['「', '」'],
])

function moveDocumentBlocks(view: EditorView, direction: -1 | 1): boolean {
  const { selection, tr } = view.state
  const range = selection.$from.blockRange(selection.$to, (node) => node.type.name === 'doc' || LIST_NODE_NAMES.has(node.type.name))
  if (!range) return false
  const { parent, start, end, startIndex, endIndex } = range
  const neighborIndex = direction === -1 ? startIndex - 1 : endIndex
  if (neighborIndex < 0 || neighborIndex >= parent.childCount) return false
  const neighbor = parent.child(neighborIndex)
  const parentStart = range.$from.start(range.depth)
  const moved = parent.content.cut(start - parentStart, end - parentStart)
  const neighborContent = Fragment.from(neighbor)
  const shift = direction * neighbor.nodeSize
  if (direction === -1) tr.replaceWith(start + shift, end, moved.append(neighborContent))
  else tr.replaceWith(start, end + shift, neighborContent.append(moved))
  const next = selection instanceof TextSelection ? TextSelection.create(tr.doc, selection.anchor + shift, selection.head + shift)
    : selection instanceof NodeSelection ? NodeSelection.create(tr.doc, selection.from + shift)
    : Selection.near(tr.doc.resolve(selection.from + shift))
  view.dispatch(closeHistory(tr.setSelection(next)).scrollIntoView())
  return true
}

const GITHUB_ALERT_PREFIX_RE = /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=[ \t]*(?:\n|$))/i
const GITHUB_ALERT_CLASSES: Readonly<Record<GitHubAlertKind, string>> = {
  note: 'helmx-md-alert helmx-md-alert--note', tip: 'helmx-md-alert helmx-md-alert--tip',
  important: 'helmx-md-alert helmx-md-alert--important', warning: 'helmx-md-alert helmx-md-alert--warning',
  caution: 'helmx-md-alert helmx-md-alert--caution',
}

type ListWrapKind = 'bulletList' | 'orderedList' | 'taskList' | 'blockquote'
const LIST_WRAP_COMMANDS: Record<ListWrapKind, { key: CmdKey<unknown> }> = {
  bulletList: wrapInBulletListCommand, orderedList: wrapInOrderedListCommand,
  taskList: wrapInBulletListCommand, blockquote: wrapInBlockquoteCommand,
}

export const EMPTY_ACTIVE_STATE: MarkdownEditorActiveState = Object.freeze({
  headingLevel: 0, bold: false, italic: false, strike: false, inlineCode: false,
  codeBlock: false, codeBlockLanguage: '', bulletList: false, orderedList: false,
  taskList: false, blockquote: false, linkHref: null, table: null,
})
export const EMPTY_CURSOR_CONTEXT: MarkdownEditorCursorContext = Object.freeze({
  textBeforeCursor: '', textAfterCursor: '', hasSelection: false, hasTextSelection: false,
  isAtDocStart: true, isAtDocEnd: true, inStructuredBlock: false,
})

const EMPTY_FIND_MATCH_STATE: MarkdownFindMatchState = Object.freeze({ count: 0, activeIndex: -1 })
const EMPTY_LINK_CONTEXT: MarkdownEditorLinkContext = Object.freeze({ href: null, text: '', hasSelection: false })
const LEAF_TEXT_SERIALIZER = (leaf: ProseNode): string => (leaf.type.name === 'hardbreak' ? '\n' : '\uFFFC')

const INTERACTION_PLUGIN_KEY = new PluginKey('helmx-md-editor-interaction')
const SLOT_DECORATION_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-slot-decorations')
const CODE_HIGHLIGHT_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-code-highlight')
const ALERT_DECORATION_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-alert-decorations')
const FIND_DECORATION_PLUGIN_KEY = new PluginKey<FindPluginState>('helmx-md-find-decorations')

const commonmarkWithoutEmptyLineBr = commonmark.filter(
  (plugin) => !(remarkPreserveEmptyLinePlugin as readonly unknown[]).includes(plugin),
)

const cleanEmptyListItemSchema = extendListItemSchemaForTask.extendSchema((prev) => (ctx) => {
  const base = prev(ctx)
  return {
    ...base,
    toMarkdown: {
      ...base.toMarkdown,
      runner: (state, node) => {
        if (node.attrs.checked == null && node.childCount === 1 && node.firstChild?.type.name === 'paragraph' && node.firstChild.content.size === 0) {
          state.addNode('listItem', [], undefined, { spread: node.attrs.spread })
          return
        }
        base.toMarkdown.runner(state, node)
      },
    },
  }
})

// ---- Selection, inspection & plain-text helpers ----

const resolvePreferredTextSelection = (doc: ProseNode, edge: 'start' | 'end'): Selection =>
  edge === 'start'
    ? (Selection.findFrom(doc.resolve(0), 1, true) ?? Selection.atStart(doc))
    : (Selection.findFrom(doc.resolve(doc.content.size), -1, true) ?? Selection.atEnd(doc))

function resolvePreservedTextSelection(doc: ProseNode, prevFrom: number): Selection {
  const pos = Math.max(0, Math.min(prevFrom, doc.content.size))
  const resolved = doc.resolve(pos)
  return resolved.parent.isTextblock
    ? TextSelection.create(doc, pos)
    : (Selection.findFrom(resolved, -1, true) ?? Selection.findFrom(resolved, 1, true) ?? resolvePreferredTextSelection(doc, 'end'))
}

function findEnclosingNodeDepth(state: EditorState, nodeName: string): number {
  const { $from } = state.selection
  for (let d = $from.depth; d >= 1; d -= 1) if ($from.node(d).type.name === nodeName) return d
  return -1
}

function findEnclosingPreviewCodeBlockDepth($pos: ResolvedPos, isPreview: (n: ProseNode) => boolean): number {
  for (let d = $pos.depth; d >= 1; d -= 1) {
    const node = $pos.node(d)
    if (node.type.name === 'code_block' && isPreview(node)) return d
  }
  return -1
}

function findNonPreviewTextSelection(doc: ProseNode, startPos: number, dir: 1 | -1, isPreview: (n: ProseNode) => boolean): Selection | null {
  let cursor = Math.max(0, Math.min(startPos, doc.content.size))
  for (let guard = 0; guard < 128; guard += 1) {
    const found = Selection.findFrom(doc.resolve(cursor), dir, true)
    if (found === null) return null
    const depth = findEnclosingPreviewCodeBlockDepth(found.$from, isPreview)
    if (depth === -1) return found
    cursor = dir === 1 ? found.$from.after(depth) : found.$from.before(depth)
  }
  return null
}

function resolvePointTextSelection(doc: ProseNode, rawPos: number, avoidPreview: boolean, isPreview: (n: ProseNode) => boolean): Selection {
  const pos = Math.max(0, Math.min(rawPos, doc.content.size))
  const resolved = doc.resolve(pos)
  if (resolved.parent.isTextblock) {
    const d = avoidPreview ? findEnclosingPreviewCodeBlockDepth(resolved, isPreview) : -1
    if (d === -1) return TextSelection.create(doc, pos)
    return findNonPreviewTextSelection(doc, resolved.after(d), 1, isPreview)
      ?? findNonPreviewTextSelection(doc, resolved.before(d), -1, isPreview)
      ?? TextSelection.create(doc, pos)
  }
  return (avoidPreview ? findNonPreviewTextSelection(doc, pos, 1, isPreview) : null)
    ?? (avoidPreview ? findNonPreviewTextSelection(doc, pos, -1, isPreview) : null)
    ?? Selection.findFrom(resolved, 1, true)
    ?? Selection.findFrom(resolved, -1, true)
    ?? resolvePreferredTextSelection(doc, 'start')
}

const isDocVisuallyEmpty = (doc: ProseNode): boolean =>
  doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && doc.firstChild.content.size === 0

/** Snap a DOM-mapped position pair onto inline content so `TextSelection` endpoints are always valid. */
function resolveDomRangeTextSelection(doc: ProseNode, rawFrom: number, rawTo: number): Selection | null {
  const clamp = (pos: number): number => Math.max(0, Math.min(pos, doc.content.size))
  const from = clamp(rawFrom), to = clamp(rawTo)
  const $from = doc.resolve(from)
  const resolvedFrom = $from.parent.inlineContent ? from : (Selection.findFrom($from, 1, true)?.from ?? null)
  if (resolvedFrom === null) return null
  if (to === from) return TextSelection.create(doc, resolvedFrom)
  const $to = doc.resolve(to)
  const resolvedTo = $to.parent.inlineContent ? to : (Selection.findFrom($to, -1, true)?.to ?? resolvedFrom)
  return TextSelection.create(doc, resolvedFrom, Math.max(resolvedFrom, resolvedTo))
}

function restoreTrailingSpaces(doc: ProseNode, markdown: string): ProseNode {
  const trailing = /([ ]+)$/.exec(markdown)?.[1]
  const lastIdx = doc.childCount - 1
  const lastBlock = lastIdx >= 0 ? doc.child(lastIdx) : null
  if (!trailing || !lastBlock || lastBlock.type.name !== 'paragraph' || lastBlock.textContent.endsWith(trailing)) return doc
  return doc.copy(doc.content.replaceChild(lastIdx, lastBlock.copy(lastBlock.content.append(Fragment.from(doc.type.schema.text(trailing))))))
}

function isMarkActive(state: EditorState, markType: MarkType | undefined): boolean {
  if (!markType) return false
  const { from, to, empty, $from } = state.selection
  return empty ? Boolean(markType.isInSet(state.storedMarks ?? $from.marks())) : state.doc.rangeHasMark(from, to, markType)
}

function getActiveLinkHref(state: EditorState, linkType: MarkType | undefined): string | null {
  if (!linkType) return null
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const mark = linkType.isInSet(state.storedMarks ?? $from.marks())
    return mark ? (typeof mark.attrs.href === 'string' ? mark.attrs.href : '') : null
  }
  let href: string | null = null
  state.doc.nodesBetween(from, to, (node) => {
    if (href !== null) return false
    const mark = linkType.isInSet(node.marks)
    if (mark) { href = typeof mark.attrs.href === 'string' ? mark.attrs.href : ''; return false }
    return true
  })
  return href
}

function computeTableState(state: EditorState): MarkdownEditorTableState | null {
  if (!isInTable(state)) return null
  try {
    const rect = selectedRect(state)
    const rawAlign = state.doc.nodeAt(rect.tableStart + rect.map.positionAt(0, rect.left, rect.table))?.attrs?.alignment
    const alignment: MarkdownTableAlignment = rawAlign === 'center' || rawAlign === 'right' ? rawAlign : 'left'
    return { inTable: true, inHeaderRow: rect.top === 0, rowCount: rect.map.height, colCount: rect.map.width, alignment }
  } catch { return null }
}

function computeActiveState(state: EditorState | undefined): MarkdownEditorActiveState {
  if (!state?.selection) return EMPTY_ACTIVE_STATE
  const { $from } = state.selection
  let headingLevel: 0 | 1 | 2 | 3 = 0
  let codeBlock = false, codeBlockLanguage = '', blockquote = false, bulletList = false, orderedList = false, taskList = false, sawList = false

  for (let d = $from.depth; d >= 1; d -= 1) {
    const node = $from.node(d)
    const name = node.type.name
    if (name === 'heading' && headingLevel === 0) {
      const lvl = Number(node.attrs.level)
      if (lvl === 1 || lvl === 2 || lvl === 3) headingLevel = lvl
    } else if (name === 'code_block' && !codeBlock) {
      codeBlock = true
      codeBlockLanguage = typeof node.attrs.language === 'string' ? node.attrs.language : ''
    } else if (name === 'blockquote') blockquote = true
    else if (name === 'list_item' && !sawList) { if (node.attrs.checked != null) taskList = true }
    else if ((name === 'bullet_list' || name === 'ordered_list') && !sawList) {
      sawList = true
      if (name === 'ordered_list') orderedList = true
      else if (!taskList) bulletList = true
    }
  }
  const { marks } = state.schema
  return {
    headingLevel, bold: isMarkActive(state, marks.strong), italic: isMarkActive(state, marks.emphasis),
    strike: isMarkActive(state, marks.strike_through), inlineCode: isMarkActive(state, marks.inlineCode),
    codeBlock, codeBlockLanguage, bulletList, orderedList, taskList, blockquote,
    linkHref: getActiveLinkHref(state, marks.link), table: computeTableState(state),
  }
}

function computeCursorContext(state: EditorState | undefined): MarkdownEditorCursorContext {
  if (!state?.selection) return EMPTY_CURSOR_CONTEXT
  const { from, to, empty, $from } = state.selection
  let inStructuredBlock = false
  for (let d = $from.depth; d >= 1; d -= 1) {
    if (STRUCTURED_BLOCK_NODE_NAMES.has($from.node(d).type.name)) { inStructuredBlock = true; break }
  }
  return {
    textBeforeCursor: state.doc.textBetween(0, from, '\n', LEAF_TEXT_SERIALIZER),
    textAfterCursor: state.doc.textBetween(to, state.doc.content.size, '\n', LEAF_TEXT_SERIALIZER),
    hasSelection: !empty,
    hasTextSelection: !empty && state.doc.textBetween(from, to, '\n', '').trim() !== '',
    isAtDocStart: empty && from <= Selection.atStart(state.doc).from,
    isAtDocEnd: empty && to >= Selection.atEnd(state.doc).to,
    inStructuredBlock,
  }
}

function resolveDeleteStartPos(doc: ProseNode, cursorPos: number, deleteChars: number): number {
  if (deleteChars <= 0) return cursorPos
  const blockStart = doc.resolve(cursorPos).start()
  if (cursorPos - blockStart >= deleteChars) {
    const candidate = cursorPos - deleteChars
    if (doc.textBetween(candidate, cursorPos, '\n', LEAF_TEXT_SERIALIZER).length === deleteChars) return candidate
  }
  let low = 0, high = cursorPos
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (doc.textBetween(mid, cursorPos, '\n', LEAF_TEXT_SERIALIZER).length >= deleteChars) low = mid + 1
    else high = mid
  }
  return Math.max(1, low - 1)
}

function buildPlainTextSlice(pmSchema: Schema, rawText: string, newlineAsHardbreak: boolean): Slice {
  const normalized = rawText.replace(/\r\n?/g, '\n')
  const paraType = pmSchema.nodes.paragraph
  const hbType = pmSchema.nodes.hardbreak
  if (!paraType) return new Slice(Fragment.from(pmSchema.text(normalized)), 0, 0)
  if (!newlineAsHardbreak) {
    return new Slice(Fragment.fromArray(normalized.split('\n').map((l) => paraType.create(null, l ? [pmSchema.text(l)] : []))), 1, 1)
  }
  return new Slice(Fragment.fromArray(normalized.split(/\n{2,}/).map((block) => {
    const nodes: ProseNode[] = []
    block.split('\n').forEach((line, i) => {
      if (i > 0 && hbType) nodes.push(hbType.create({ isInline: true }))
      if (line.length > 0) nodes.push(pmSchema.text(line))
    })
    return paraType.create(null, nodes)
  })), 1, 1)
}

function replaceRangeWithPlainFragment(view: EditorView, from: number, to: number, text: string, hardBreakStyle: MarkdownHardBreakStyle): void {
  const { state } = view
  const normalized = text.replace(/\r\n?/g, '\n')
  if (normalized === '') { if (from !== to) view.dispatch(state.tr.delete(from, to).scrollIntoView()); return }
  if (findEnclosingNodeDepth(state, 'code_block') !== -1 || !normalized.includes('\n')) {
    const tr = state.tr.insertText(normalized, from, to)
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + normalized.length)).scrollIntoView())
    return
  }
  view.dispatch(state.tr.replaceRange(from, to, buildPlainTextSlice(state.schema, normalized, hardBreakStyle === 'newline')).scrollIntoView())
}

function findMarkRange(state: EditorState, pos: number, markType: MarkType): { from: number; to: number } | null {
  const $pos = state.doc.resolve(pos)
  const parentStart = $pos.start()
  const segments: Array<{ from: number; to: number; mark: ReturnType<MarkType['isInSet']> }> = []
  $pos.parent.forEach((child, offset) => {
    segments.push({ from: parentStart + offset, to: parentStart + offset + child.nodeSize, mark: markType.isInSet(child.marks) })
  })
  const hitIdx = segments.findIndex((seg) => seg.mark && seg.from <= pos && pos <= seg.to)
  if (hitIdx === -1) return null
  const targetMark = segments[hitIdx]!.mark!
  let startIdx = hitIdx, endIdx = hitIdx
  while (startIdx > 0 && segments[startIdx - 1]!.mark?.eq(targetMark)) startIdx -= 1
  while (endIdx + 1 < segments.length && segments[endIdx + 1]!.mark?.eq(targetMark)) endIdx += 1
  return { from: segments[startIdx]!.from, to: segments[endIdx]!.to }
}

// ---- Decoration & Find plugin helpers ----

function buildTemplateSlotDecorations(doc: ProseNode, enabled: boolean): DecorationSet {
  if (!enabled) return DecorationSet.empty
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') return false
    if (!node.isText || typeof node.text !== 'string' || !node.text.includes('{{') || node.marks.some((m) => m.type.name === 'inlineCode')) return true
    for (const occ of findTemplateSlotOccurrences(node.text)) {
      decos.push(Decoration.inline(pos + occ.from, pos + occ.to, {
        class: 'helmx-md-slot-pill', 'data-slot-kind': occ.kind, ...(occ.format !== undefined ? { 'data-slot-format': occ.format } : {}),
      }))
    }
    return true
  })
  return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty
}

function createAlertIconWidget(doc: Document, kind: GitHubAlertKind): HTMLSpanElement {
  const wrap = doc.createElement('span')
  wrap.className = 'helmx-md-alert-icon'
  wrap.setAttribute('aria-hidden', 'true')
  const svg = doc.createElementNS(SVG_NS, 'svg')
  const attrs = {
    width: '16', height: '16', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  for (const spec of GITHUB_ALERT_ICON_PATHS[kind]) {
    const el = doc.createElementNS(SVG_NS, spec.tag ?? 'path')
    for (const [k, v] of Object.entries(spec)) if (k !== 'tag') el.setAttribute(k, v)
    svg.appendChild(el)
  }
  wrap.appendChild(svg)
  return wrap
}

function buildGitHubAlertDecorations(doc: ProseNode, labels: GitHubAlertLabels): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') return false
    if (node.type.name === 'blockquote' && node.firstChild?.type.name === 'paragraph') {
      const m = GITHUB_ALERT_PREFIX_RE.exec(node.firstChild.textContent)
      if (m !== null) {
        const kind = m[1]!.toLowerCase() as GitHubAlertKind
        decos.push(Decoration.node(pos, pos + node.nodeSize, { class: GITHUB_ALERT_CLASSES[kind], 'data-alert-type': kind }))
        const firstInline = node.firstChild.firstChild
        if (firstInline?.isText && typeof firstInline.text === 'string' && firstInline.text.slice(0, m[0].length) === m[0]) {
          const paraContentStart = pos + 2
          const markerFrom = paraContentStart + m[0].indexOf('[')
          const markerTo = paraContentStart + m[0].length
          const localized = labels[kind]?.trim() ?? ''
          const showSubtitle = localized !== '' && localized.toLowerCase() !== kind
          decos.push(Decoration.widget(markerFrom, (view) => createAlertIconWidget(view.dom.ownerDocument, kind), { side: -1, key: `alert-icon-${kind}` }))
          decos.push(Decoration.inline(markerFrom, markerTo, {
            class: 'helmx-md-alert-marker',
            ...(showSubtitle ? { 'data-alert-label': localized } : {}),
          }))
        }
      }
    }
    return true
  })
  return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty
}

function findMatchesInProseDoc(doc: ProseNode, query: string, matchCase: boolean): TextMatchRange[] {
  if (query === '') return []
  const results: TextMatchRange[] = []
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    let text = ''
    const posMap: number[] = []
    node.forEach((child, offset) => {
      const childPos = pos + 1 + offset
      if (child.isText && typeof child.text === 'string') {
        text += child.text
        for (let i = 0; i < child.text.length; i += 1) posMap.push(childPos + i)
      } else { text += '\uFFFC'; posMap.push(childPos) }
    })
    if (text === '') return false
    for (const r of findLiteralRangesInText(text, query, matchCase)) {
      const pmFrom = posMap[r.from], pmLast = posMap[r.to - 1]
      if (pmFrom !== undefined && pmLast !== undefined) results.push({ from: pmFrom, to: pmLast + 1 })
    }
    return false
  })
  return results
}

interface FindPluginState {
  readonly query: string; readonly matchCase: boolean
  readonly matches: ReadonlyArray<TextMatchRange>; readonly activeIndex: number; readonly decorations: DecorationSet
}
type FindPluginMeta =
  | { readonly type: 'set-query'; readonly query: string; readonly matchCase: boolean; readonly anchorPos: number }
  | { readonly type: 'set-active'; readonly activeIndex: number }
  | { readonly type: 'after-replace'; readonly anchorPos: number }
  | { readonly type: 'clear' }

const EMPTY_FIND_STATE: FindPluginState = Object.freeze({ query: '', matchCase: false, matches: [], activeIndex: -1, decorations: DecorationSet.empty })

function buildFindDecorations(doc: ProseNode, matches: ReadonlyArray<TextMatchRange>, activeIndex: number): DecorationSet {
  const decos: Decoration[] = []
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]!
    if (m.from >= 0 && m.to <= doc.content.size && m.to > m.from) {
      decos.push(Decoration.inline(m.from, m.to, { class: i === activeIndex ? 'helmx-md-find-match helmx-md-find-match--active' : 'helmx-md-find-match' }))
    }
  }
  return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty
}

function computeFindPluginState(doc: ProseNode, query: string, matchCase: boolean, anchorPos: number, keepIndex?: number): FindPluginState {
  if (query === '') return EMPTY_FIND_STATE
  const matches = findMatchesInProseDoc(doc, query, matchCase)
  const activeIndex = matches.length === 0 ? -1 : keepIndex !== undefined && keepIndex >= 0 && keepIndex < matches.length ? keepIndex : findClosestMatchIndex(matches, anchorPos, 1)
  return { query, matchCase, matches, activeIndex, decorations: buildFindDecorations(doc, matches, activeIndex) }
}

const toPublicFindState = (state: FindPluginState | undefined): MarkdownFindMatchState =>
  !state || state.matches.length === 0 ? EMPTY_FIND_MATCH_STATE : { count: state.matches.length, activeIndex: state.activeIndex }

function createTableNodeView(node: ProseNode, doc: Document) {
  const wrap = doc.createElement('div')
  wrap.className = 'helmx-md-table-wrap'
  const table = doc.createElement('table')
  const tbody = doc.createElement('tbody')
  table.appendChild(tbody)
  wrap.appendChild(table)
  return {
    dom: wrap, contentDOM: tbody,
    update: (updated: ProseNode): boolean => updated.type === node.type,
    ignoreMutation: (m: { type: string; target: Node }): boolean => m.type === 'attributes' && (m.target === wrap || m.target === table),
  }
}

const hasImageClipboardPayload = (dt: DataTransfer | null): boolean => Boolean(dt && (
  Array.from(dt.files ?? []).some((f) => f.type.startsWith('image/')) ||
  Array.from(dt.items ?? []).some((i) => i.kind === 'file' && i.type.startsWith('image/'))
))

function syncDomAttributes(dom: HTMLElement, p: { isEmpty: boolean; placeholder?: string } & MarkdownControlAttributes): void {
  const map: ReadonlyArray<readonly [string, string | undefined]> = [
    ['data-empty', p.isEmpty ? 'true' : undefined], ['data-placeholder', p.placeholder || undefined],
    ['id', p.controlId || undefined], ['aria-label', p.ariaLabel || undefined],
    ['aria-describedby', p.ariaDescribedBy || undefined], ['aria-invalid', p.ariaInvalid ? 'true' : undefined],
    ['aria-required', p.ariaRequired ? 'true' : undefined],
  ]
  for (const [k, v] of map) if (v !== undefined) dom.setAttribute(k, v); else dom.removeAttribute(k)
}

function createNoopDestroyedInstance(initialMarkdown: string): MarkdownWysiwygEditorInstance {
  const noop = (): void => {}, retFalse = () => false, retEmptyFind = () => EMPTY_FIND_MATCH_STATE
  return {
    toggleHeading: noop, toggleBold: noop, toggleItalic: noop, toggleStrike: noop, toggleInlineCode: noop,
    insertCodeBlock: noop, insertCodeBlockWithLanguagePicker: noop, exitCodeBlock: retFalse, setCodeBlockLanguage: noop,
    toggleBulletList: noop, toggleOrderedList: noop, toggleTaskList: noop, toggleTaskItemChecked: retFalse,
    toggleBlockquote: noop, insertAlert: noop, insertHr: noop, setLink: noop,
    getLinkContext: () => EMPTY_LINK_CONTEXT, getSelectedText: () => '',
    setFindQuery: retEmptyFind, findNextMatch: retEmptyFind, findPrevMatch: retEmptyFind,
    replaceCurrentMatch: retEmptyFind, replaceAllMatches: () => ({ replaced: 0, state: EMPTY_FIND_MATCH_STATE }),
    clearFind: noop, insertImage: noop, insertLink: noop, insertTable: noop,
    addTableRowBefore: retFalse, addTableRowAfter: retFalse, deleteTableRow: retFalse,
    addTableColBefore: retFalse, addTableColAfter: retFalse, deleteTableCol: retFalse,
    setTableColumnAlignment: retFalse, deleteTable: retFalse,
    undo: noop, redo: noop, setEditable: noop, setPlaceholder: noop,
    setHighlightTemplateSlots: noop, setCodeBlockLabels: noop, setAlertLabels: noop, refreshCodeBlockPreviews: noop,
    setControlAttributes: noop, setMarkdown: noop, applyMarkdownEdit: noop,
    getCursorContext: () => EMPTY_CURSOR_CONTEXT, replaceBeforeCursor: noop, insertText: noop,
    replaceAllPlainText: noop, focus: noop, focusTrailingParagraph: retFalse, focusAtPoint: retFalse, selectDomRange: retFalse,
    getActiveState: () => EMPTY_ACTIVE_STATE, getMarkdown: () => initialMarkdown, destroy: noop,
  }
}

function replaceRangeWithLinkText(view: EditorView, from: number, to: number, label: string, marks: readonly Mark[]): void {
  const tr = view.state.tr.replaceWith(from, to, view.state.schema.text(label, marks))
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + label.length)).setStoredMarks([]).scrollIntoView())
}

// ---- Main factory ----

export async function createMarkdownWysiwygEditor(options: MarkdownWysiwygEditorOptions): Promise<MarkdownWysiwygEditorInstance> {
  if (options.signal?.aborted) return createNoopDestroyedInstance(options.initialMarkdown)

  const promptSafe = options.promptSafe === true
  const hardBreakStyle: MarkdownHardBreakStyle = options.hardBreakStyle ?? 'backslash'
  let destroyed = false, cleanedUp = false, hydrated = false, suppressUserChange = false
  let editable = options.editable ?? true
  let highlightSlots = options.highlightTemplateSlots === true
  let placeholder = options.placeholder
  let codeBlockLabels: CodeBlockLabels = options.codeBlockLabels ?? DEFAULT_CODE_BLOCK_LABELS
  let alertLabels: GitHubAlertLabels = options.alertLabels ?? DEFAULT_ALERT_LABELS
  let controlAttrs: MarkdownControlAttributes = {
    controlId: options.controlId, ariaLabel: options.ariaLabel, ariaDescribedBy: options.ariaDescribedBy,
    ariaInvalid: options.ariaInvalid, ariaRequired: options.ariaRequired,
  }
  let preserveTrailingNewline = options.initialMarkdown.endsWith('\n')
  let lastSerialized = options.initialMarkdown
  let activeSlotRestoreMap = new Map<string, string>()
  let activeNoncePrefix = 'HELMXSLOTTOKEN'
  let plainPasteRequestedUntil = 0
  let lastEmittedFindState: MarkdownFindMatchState = EMPTY_FIND_MATCH_STATE
  let editor: Editor | null = null
  let liveInstance: MarkdownWysiwygEditorInstance | null = null

  const activeNodeViewCleanups = new Set<() => void>()
  const activeCodeBlockControllers = new Set<CodeBlockNodeViewController>()
  const previewSlotsById = new Map<string, CodeBlockPreviewSlot>()

  const prepareMarkdownForParse = (raw: string): string => {
    const pre = preProcessMarkdownForParse(raw, { promptSafe, hardBreakStyle })
    activeSlotRestoreMap = pre.slotRestoreMap
    activeNoncePrefix = pre.noncePrefix
    return pre.markdown
  }
  const parseNextDoc = (mdParser: (md: string) => ProseNode, nextMd: string): ProseNode => {
    let nextDoc: ProseNode
    try { nextDoc = mdParser(prepareMarkdownForParse(nextMd)) } finally { activeSlotRestoreMap = new Map() }
    return promptSafe && !nextMd.endsWith('\n') ? restoreTrailingSpaces(nextDoc, nextMd) : nextDoc
  }
  const syncViewDomAttributes = (view: EditorView): void =>
    syncDomAttributes(view.dom, { isEmpty: isDocVisuallyEmpty(view.state.doc), placeholder, ...controlAttrs })

  const emitPreviewSlots = (): void => { if (!destroyed) options.onCodeBlockPreviewSlotsChange?.([...previewSlotsById.values()]) }
  const upsertPreviewSlot = (slot: CodeBlockPreviewSlot): void => {
    const cur = previewSlotsById.get(slot.id)
    if (cur && cur.container === slot.container && cur.language === slot.language && cur.code === slot.code) return
    previewSlotsById.set(slot.id, slot)
    emitPreviewSlots()
  }
  const removePreviewSlot = (slotId: string): void => { if (previewSlotsById.delete(slotId)) emitPreviewSlots() }
  const syncCodeBlockControllers = (): void => { for (const c of activeCodeBlockControllers) c.syncState() }
  const flushNodeViewCleanups = (): void => {
    for (const c of [...activeCodeBlockControllers]) try { c.destroy() } catch { /* ignore */ }
    activeCodeBlockControllers.clear()
    for (const fn of [...activeNodeViewCleanups]) try { fn() } catch { /* ignore */ }
    activeNodeViewCleanups.clear()
    if (previewSlotsById.size > 0) { previewSlotsById.clear(); options.onCodeBlockPreviewSlotsChange?.([]) }
  }

  const mountEl = options.container.ownerDocument.createElement('div')
  mountEl.className = 'helmx-md-mount'
  options.container.appendChild(mountEl)

  const cleanupMountedEditor = (): void => {
    if (cleanedUp) return
    cleanedUp = true; destroyed = true; liveInstance = null
    options.signal?.removeEventListener('abort', onAbort)
    flushNodeViewCleanups()
    mountEl.remove()
    const target = editor
    editor = null
    if (target !== null) void target.destroy(true).catch(() => {}).finally(() => mountEl.remove())
  }
  function onAbort(): void { destroyed = true; if (hydrated) cleanupMountedEditor() }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  // Incremental serialization: ProseMirror structural sharing keeps untouched top-level blocks identical
  // across transactions, so per-keystroke serialization only re-stringifies the edited block (and its
  // siblings are joined with the same blank line mdast uses between root children).
  const blockMarkdownCache = new WeakMap<ProseNode, string>()
  let lastSerializedDoc: ProseNode | null = null
  const serializeDoc = (doc: ProseNode): string => {
    if (editor === null || doc === lastSerializedDoc) return lastSerialized
    lastSerializedDoc = doc
    if (isDocVisuallyEmpty(doc) && !preserveTrailingNewline) return (lastSerialized = '')
    const raw = editor.action((ctx) => {
      const serializer = ctx.get(serializerCtx)
      const docType = ctx.get(schemaCtx).nodes.doc
      if (!docType) return serializer(doc)
      const parts: string[] = []
      let previousList = false
      for (let i = 0; i < doc.childCount; i += 1) {
        const child = doc.child(i)
        const list = LIST_NODE_NAMES.has(child.type.name)
        // The remark serializer alternates markers across adjacent lists to keep them separate on reparse.
        if (previousList && list) return serializer(doc)
        previousList = list
        let text = blockMarkdownCache.get(child)
        if (text === undefined) {
          text = serializer(docType.create(null, Fragment.from(child))).replace(/\n$/, '')
          blockMarkdownCache.set(child, text)
        }
        parts.push(text)
      }
      return parts.join('\n\n') + '\n'
    })
    return (lastSerialized = postProcessSerializedMarkdown(raw, { promptSafe, hardBreakStyle, preserveTrailingNewline }))
  }

  const createDocDecorationPlugin = (key: PluginKey<DecorationSet>, build: (doc: ProseNode) => DecorationSet, rebuildOnMeta = false) =>
    $prose(() => new Plugin<DecorationSet>({
      key,
      state: {
        init: (_cfg, state) => build(state.doc),
        apply: (tr, oldSet, _o, next) => (tr.docChanged || (rebuildOnMeta && tr.getMeta(key) !== undefined) ? build(next.doc) : oldSet),
      },
      props: { decorations: (state) => key.getState(state) ?? DecorationSet.empty },
    }))

  const emitFindMatchState = (next: MarkdownFindMatchState): void => {
    if (next.count === lastEmittedFindState.count && next.activeIndex === lastEmittedFindState.activeIndex) return
    lastEmittedFindState = next
    options.onFindMatchChange?.(next)
  }
  const scrollActiveFindMatchIntoView = (view: EditorView): void => {
    const el = view.dom.querySelector<HTMLElement>('.helmx-md-find-match--active')
    if (el && typeof el.scrollIntoView === 'function') try { el.scrollIntoView({ block: 'nearest' }) } catch { /* ignore */ }
  }
  const revealFindMatch = (view: EditorView, match: TextMatchRange | undefined): void => {
    if (!match) return
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, match.from, match.to)).setMeta('addToHistory', false))
    scrollActiveFindMatchIntoView(view)
  }

  const findDecorationPlugin = $prose(() => new Plugin<FindPluginState>({
    key: FIND_DECORATION_PLUGIN_KEY,
    state: {
      init: () => EMPTY_FIND_STATE,
      apply: (tr, prev, _o, next) => {
        const meta = tr.getMeta(FIND_DECORATION_PLUGIN_KEY) as FindPluginMeta | undefined
        if (meta !== undefined) {
          if (meta.type === 'clear') return EMPTY_FIND_STATE
          if (meta.type === 'set-query') return computeFindPluginState(next.doc, meta.query, meta.matchCase, meta.anchorPos)
          if (meta.type === 'after-replace') return computeFindPluginState(next.doc, prev.query, prev.matchCase, meta.anchorPos)
          if (prev.matches.length === 0) return prev
          const activeIndex = ((meta.activeIndex % prev.matches.length) + prev.matches.length) % prev.matches.length
          if (activeIndex === prev.activeIndex && !tr.docChanged) return prev
          return { ...prev, activeIndex, decorations: buildFindDecorations(next.doc, prev.matches, activeIndex) }
        }
        return tr.docChanged && prev.query !== ''
          ? computeFindPluginState(next.doc, prev.query, prev.matchCase, next.selection.from, prev.activeIndex)
          : prev
      },
    },
    props: { decorations: (state) => FIND_DECORATION_PLUGIN_KEY.getState(state)?.decorations ?? DecorationSet.empty },
  }))

  const exitCodeBlockInView = (view: EditorView, stripTrailingChars = 0): boolean => {
    if (!editable) return false
    const codeDepth = findEnclosingNodeDepth(view.state, 'code_block')
    const paraType = view.state.schema.nodes.paragraph
    if (codeDepth === -1 || !paraType) return false
    const { $from } = view.state.selection
    const parent = $from.node(codeDepth - 1)
    const insertIndex = $from.indexAfter(codeDepth - 1)
    if (!parent.canReplaceWith(insertIndex, insertIndex, paraType)) return false
    let tr = view.state.tr
    if (stripTrailingChars > 0) {
      const endPos = $from.end(codeDepth)
      tr = tr.delete(Math.max($from.start(codeDepth), endPos - stripTrailingChars), endPos)
    }
    const afterPos = tr.mapping.map($from.after(codeDepth))
    tr = tr.insert(afterPos, paraType.create())
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, afterPos + 1)).scrollIntoView())
    return true
  }

  const insertParagraphBeforeCodeBlockInView = (view: EditorView): boolean => {
    if (!editable) return false
    const codeDepth = findEnclosingNodeDepth(view.state, 'code_block')
    const paraType = view.state.schema.nodes.paragraph
    if (codeDepth === -1 || !paraType) return false
    const { $from } = view.state.selection
    const parent = $from.node(codeDepth - 1)
    const insertIndex = $from.index(codeDepth - 1)
    if (!parent.canReplaceWith(insertIndex, insertIndex, paraType)) return false
    const beforePos = $from.before(codeDepth)
    const tr = view.state.tr.insert(beforePos, paraType.create())
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, beforePos + 1)).scrollIntoView())
    return true
  }

  const toggleTaskItemCheckedInView = (view: EditorView): boolean => {
    if (!editable) return false
    const { $from } = view.state.selection
    for (let d = $from.depth; d >= 1; d -= 1) {
      const node = $from.node(d)
      if (node.type.name === 'list_item' && node.attrs.checked != null) {
        view.dispatch(view.state.tr.setNodeAttribute($from.before(d), 'checked', !node.attrs.checked))
        return true
      }
    }
    return false
  }

  const consumeKey = (e: KeyboardEvent): true => { e.preventDefault(); e.stopPropagation(); return true }

  const handlePaste = (view: EditorView, event: ClipboardEvent): boolean => {
    if (destroyed || !editable) return false
    const dt = event.clipboardData
    if (!dt || hasImageClipboardPayload(dt)) return false
    const plain = dt.getData('text/plain')
    if (plain === '') return false
    const html = dt.getData('text/html')

    if (hardBreakStyle === 'newline') {
      if (!plain.includes('\n') && !plain.includes('\r') && html === '') return false
      event.preventDefault()
      replaceRangeWithPlainFragment(view, view.state.selection.from, view.state.selection.to, plain, 'newline')
      return true
    }
    if (editor === null) return false
    if (findEnclosingNodeDepth(view.state, 'code_block') !== -1) { plainPasteRequestedUntil = 0; return false }
    const wantsPlain = plainPasteRequestedUntil > 0 && Date.now() <= plainPasteRequestedUntil
    plainPasteRequestedUntil = 0
    if (wantsPlain) {
      event.preventDefault()
      replaceRangeWithPlainFragment(view, view.state.selection.from, view.state.selection.to, plain, hardBreakStyle)
      return true
    }
    if (hasSemanticRichHtml(html)) return false

    const trimmedUrl = plain.trim()
    if (!view.state.selection.empty && isSingleHttpUrl(trimmedUrl)) {
      const linkType = view.state.schema.marks.link
      if (linkType) {
        event.preventDefault()
        const { from, to } = view.state.selection
        view.dispatch(view.state.tr.removeMark(from, to, linkType).addMark(from, to, linkType.create({ href: trimmedUrl })).scrollIntoView())
        return true
      }
    }
    if (!looksLikeMarkdownText(plain)) return false

    let parsedDoc: ProseNode | null = null
    try { editor.action((ctx) => { parsedDoc = parseNextDoc(ctx.get(parserCtx), plain.replace(/\r\n?/g, '\n')) }) } catch { return false }
    const docNode = parsedDoc as ProseNode | null
    if (!docNode || docNode.childCount === 0 || isDocVisuallyEmpty(docNode)) return false

    event.preventDefault()
    const firstIsPara = docNode.firstChild?.type.name === 'paragraph'
    const lastIsPara = docNode.lastChild?.type.name === 'paragraph'
    const slice = docNode.childCount === 1 && firstIsPara
      ? new Slice(docNode.content, 1, 1)
      : new Slice(docNode.content, firstIsPara ? 1 : 0, lastIsPara ? 1 : 0)
    view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
    return true
  }

  const interactionPlugin = $prose(() => new Plugin({
    key: INTERACTION_PLUGIN_KEY,
    view: (initialView) => {
      syncViewDomAttributes(initialView)
      return {
        update(view, prevState) {
          if (destroyed) return
          const docChanged = !prevState.doc.eq(view.state.doc)
          const selChanged = !prevState.selection.eq(view.state.selection)
          if (docChanged) syncViewDomAttributes(view)
          if (docChanged || selChanged) {
            for (const c of activeCodeBlockControllers) c.syncSelection(view.state)
            options.onSelectionChange?.(computeActiveState(view.state))
            options.onCursorContextChange?.(computeCursorContext(view.state))
          }
          emitFindMatchState(toPublicFindState(FIND_DECORATION_PLUGIN_KEY.getState(view.state)))
          if (hydrated && !suppressUserChange && docChanged) options.onUserMarkdownChange(serializeDoc(view.state.doc))
        },
      }
    },
    props: {
      nodeViews: {
        code_block: (node, view, getPos) => createCodeBlockNodeView({
          initialNode: node, view, getPos, ownerDocument: options.container.ownerDocument,
          isEditable: () => editable, getLabels: () => codeBlockLabels,
          hasPreview: (lang) => options.hasCodeBlockPreview?.(lang) === true,
          upsertPreviewSlot, removePreviewSlot, onRequestLanguagePicker: options.onRequestCodeLanguagePicker,
          onRegisterController: (ctrl) => { activeCodeBlockControllers.add(ctrl); return () => activeCodeBlockControllers.delete(ctrl) },
        }),
        table: (node: ProseNode) => createTableNodeView(node, options.container.ownerDocument),
        ...(options.resolveImageSrc !== undefined ? {
          image: (node: ProseNode) => createResolvedImageNodeView(
            node, options.container.ownerDocument, options.resolveImageSrc!,
            (fn) => { activeNodeViewCleanups.add(fn); return () => activeNodeViewCleanups.delete(fn) },
          ),
        } : {}),
      },
      handleTextInput: (view, from, to, text) => {
        if (destroyed || !editable || !options.documentShortcuts || view.composing) return false
        const closer = WRAPPING_DELIMITERS.get(text)
        const { selection } = view.state
        if (!closer || from === to || !(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to)
          || from !== selection.from || to !== selection.to || selection.$from.parent.type.spec.code === true) return false
        const tr = view.state.tr.insertText(closer, to).insertText(text, from)
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, selection.anchor + text.length, selection.head + text.length)))
        return true
      },
      handleKeyDown: (view, event) => {
        if (destroyed || event.isComposing) return false
        const hasMod = event.ctrlKey || event.metaKey || event.altKey
        if (event.keyCode === 229 && !hasMod) return false
        if (options.onKeyDown && (options.onKeyDown(event, computeCursorContext(view.state)) === true || event.defaultPrevented)) return true

        if (options.documentShortcuts && editable && !view.composing && event.keyCode !== 229
          && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !isInTable(view.state)
          && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && moveDocumentBlocks(view, event.key === 'ArrowUp' ? -1 : 1)) return consumeKey(event)
        const intent = resolveEditorKeyIntent(event)
        if (intent === 'save' && options.onSave) {
          options.onSave()
          return consumeKey(event)
        }
        if (options.onRequestFind) {
          if (intent === 'find' && options.onRequestFind({ replace: false }) !== false) return consumeKey(event)
          if (intent === 'replace' && options.onRequestFind({ replace: true }) !== false) return consumeKey(event)
        }
        if (editable && intent === 'plain-paste') plainPasteRequestedUntil = Date.now() + 200
        if (editable && !hasMod && !event.shiftKey && event.key === 'Tab' && isInTable(view.state) && liveInstance) {
          try {
            const rect = selectedRect(view.state)
            if (rect.bottom === rect.map.height && rect.right === rect.map.width && liveInstance.addTableRowAfter()) return consumeKey(event)
          } catch { /* ignore */ }
        }
        const codeDepth = editable ? findEnclosingNodeDepth(view.state, 'code_block') : -1
        if (codeDepth !== -1) {
          if (isStrictModModifier(event) && !event.altKey && event.key === 'Enter' && exitCodeBlockInView(view)) {
            return consumeKey(event)
          }
          // Milkdown's hardbreak filter drops Shift+Enter transactions inside code_block; insert a literal newline instead.
          if (!hasMod && event.shiftKey && event.key === 'Enter') {
            view.dispatch(view.state.tr.insertText('\n').scrollIntoView())
            return consumeKey(event)
          }
          if (!hasMod && !event.shiftKey && view.state.selection.empty) {
            const { $from } = view.state.selection
            if (
              event.key === 'Enter' &&
              $from.parentOffset === $from.parent.content.size &&
              $from.parent.textContent.endsWith('\n\n') &&
              exitCodeBlockInView(view, 2)
            ) {
              return consumeKey(event)
            }
            if (
              event.key === 'ArrowDown' &&
              $from.parentOffset === $from.parent.content.size &&
              Selection.findFrom(view.state.doc.resolve($from.after(codeDepth)), 1, true) === null &&
              exitCodeBlockInView(view)
            ) {
              return consumeKey(event)
            }
            if (
              event.key === 'ArrowUp' &&
              $from.parentOffset === 0 &&
              Selection.findFrom(view.state.doc.resolve($from.before(codeDepth)), -1, true) === null &&
              insertParagraphBeforeCodeBlockInView(view)
            ) {
              return consumeKey(event)
            }
            if (event.key === 'Backspace' && $from.parent.content.size === 0) {
              const paraType = view.state.schema.nodes.paragraph
              if (paraType && setBlockType(paraType)(view.state, view.dispatch)) return consumeKey(event)
            }
          }
        } else if (editable && isStrictModModifier(event) && event.shiftKey && !event.altKey) {
          if (intent === 'link' && options.onRequestLinkPopover && options.onRequestLinkPopover() !== false) return consumeKey(event)
          if (event.key === 'Enter' && toggleTaskItemCheckedInView(view)) return consumeKey(event)
        }
        if (editable && hardBreakStyle === 'newline' && event.key === 'Enter' && event.shiftKey && !hasMod) {
          event.preventDefault()
          if (view.state.schema.nodes.hardbreak) view.dispatch(view.state.tr.replaceSelectionWith(view.state.schema.nodes.hardbreak.create({ isInline: true }), true).scrollIntoView())
          return true
        }
        return false
      },
      handlePaste,
      handleDOMEvents: {
        click: (view, event) => {
          if (destroyed || !(event.target instanceof Element)) return false
          const anchor = event.target.closest('a[href]')
          if (anchor instanceof HTMLAnchorElement) {
            const href = anchor.getAttribute('href')
            if (href) {
              event.preventDefault()
              if (event.metaKey || event.ctrlKey) { options.onLinkClick?.(href, event); return true }
              return false
            }
          }
          if (editable) {
            const taskLi = event.target.closest('li[data-item-type="task"]')
            if (taskLi instanceof HTMLElement) {
              const r = taskLi.getBoundingClientRect()
              if (event.clientX >= r.left - 4 && event.clientX <= r.left + 26 && event.clientY >= r.top && event.clientY <= r.top + 30) {
                const $pos = view.state.doc.resolve(view.posAtDOM(taskLi, 0))
                for (let d = $pos.depth; d >= 1; d -= 1) {
                  const node = $pos.node(d)
                  if (node.type.name === 'list_item' && node.attrs.checked !== null) {
                    event.preventDefault()
                    view.dispatch(view.state.tr.setNodeAttribute($pos.before(d), 'checked', !node.attrs.checked))
                    return true
                  }
                }
              }
            }
          }
          return false
        },
      },
    },
  }))

  try {
    const preparedInitial = prepareMarkdownForParse(options.initialMarkdown)
    const remarkSlotRestorePlugin = () => (tree: unknown) => {
      if (activeSlotRestoreMap.size > 0 && tree && typeof tree === 'object') {
        restoreSlotsInMdast(tree as MdastLikeNode, activeSlotRestoreMap, activeNoncePrefix)
      }
    }

    const candidate = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, mountEl)
        ctx.set(defaultValueCtx, preparedInitial)
        ctx.set(remarkStringifyOptionsCtx, { ...REMARK_STRINGIFY_OPTIONS })
        ctx.update(remarkPluginsCtx, (prev) => {
          type Item = (typeof prev)[number]
          return [
            ...prev,
            ...(promptSafe ? [{ plugin: remarkDisableRawHtml as unknown as Item['plugin'], options: {} }] : []),
            { plugin: remarkSlotRestorePlugin as unknown as Item['plugin'], options: {} },
          ]
        })
        ctx.update(editorViewOptionsCtx, (prev) => ({ ...prev, editable: () => editable, attributes: { class: 'helmx-md-prosemirror', spellcheck: 'false' } }))
      })
      .use(promptSafe ? commonmarkWithoutEmptyLineBr : commonmark)
      .use(gfm)
      .use(cleanEmptyListItemSchema)
      .use(history)
      .config((ctx) => {
        if (hardBreakStyle === 'newline') {
          ctx.update(hardbreakSchema.key, (prev) => (innerCtx) => ({
            ...prev(innerCtx),
            toDOM: (node) => ['br', innerCtx.get(hardbreakAttr.key)(node)],
            toMarkdown: { match: (node) => node.type.name === 'hardbreak', runner: (state) => { state.addNode('text', undefined, '\n') } },
          }))
        }
      })
      .use(createDocDecorationPlugin(SLOT_DECORATION_PLUGIN_KEY, (doc) => buildTemplateSlotDecorations(doc, highlightSlots), true))
      .use(createDocDecorationPlugin(CODE_HIGHLIGHT_PLUGIN_KEY, buildCodeBlockHighlightDecorations))
      .use(createDocDecorationPlugin(ALERT_DECORATION_PLUGIN_KEY, (doc) => buildGitHubAlertDecorations(doc, alertLabels), true))
      .use(findDecorationPlugin)
      .use(interactionPlugin)

    editor = candidate
    await candidate.create()
    activeSlotRestoreMap = new Map()

    if (destroyed || options.signal?.aborted) {
      destroyed = true; cleanedUp = true
      options.signal?.removeEventListener('abort', onAbort)
      flushNodeViewCleanups()
      mountEl.remove()
      await candidate.destroy(true)
      mountEl.remove()
      return createNoopDestroyedInstance(options.initialMarkdown)
    }

    candidate.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      if (!(view.state.selection instanceof TextSelection)) {
        const preferred = resolvePreferredTextSelection(view.state.doc, 'start')
        if (!preferred.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(preferred).setMeta('addToHistory', false))
      }
    })
    hydrated = true

    type ActionCtx = Parameters<Parameters<Editor['action']>[0]>[0]
    const withView = (fn: (view: EditorView) => void): void => { if (!destroyed && editor) editor.action((ctx) => fn(ctx.get(editorViewCtx))) }
    // Warm the block cache while idle so the first keystroke only re-stringifies its own block.
    const warmBlockCache = (): void => { if (!destroyed && editor) editor.action((ctx) => serializeDoc(ctx.get(editorViewCtx).state.doc)) }
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => warmBlockCache(), { timeout: 2000 })
    else setTimeout(warmBlockCache, 0)
    const emitSelectionAndCursor = (): void => withView((view) => {
      options.onSelectionChange?.(computeActiveState(view.state))
      options.onCursorContextChange?.(computeCursorContext(view.state))
    })
    const runAction = (fn: (view: EditorView, ctx: ActionCtx) => void, focusFirst = true): void => {
      if (destroyed || !editor) return
      editor.action((ctx) => { const view = ctx.get(editorViewCtx); if (focusFirst) view.focus(); fn(view, ctx) })
      emitSelectionAndCursor()
    }
    const runCmd = <T,>(key: CmdKey<T>, payload?: T): void => runAction((_v, ctx) => { ctx.get(commandsCtx).call(key, payload) })
    const runTable = (fn: (view: EditorView, ctx: ActionCtx) => boolean): boolean => {
      let ok = false; runAction((v, c) => { if (isInTable(v.state)) ok = fn(v, c) }); return ok
    }
    const addTableRow = (side: 'before' | 'after'): boolean => runTable((view, ctx) => {
      const rect = selectedRect(view.state)
      if (side === 'before' && rect.top === 0) return false
      const targetRow = side === 'before' ? rect.top : rect.bottom
      let rowPos = rect.tableStart
      for (let i = 0; i < targetRow; i += 1) rowPos += rect.table.child(i).nodeSize
      let tr = addRowWithAlignment(ctx, view.state.tr, rect, targetRow)
      const nextSel = Selection.findFrom(tr.doc.resolve(rowPos), 1, true)
      if (nextSel) tr = tr.setSelection(nextSel)
      view.dispatch(tr.scrollIntoView())
      return true
    })
    const stepFindMatch = (dir: 1 | -1): MarkdownFindMatchState => {
      if (destroyed || !editor) return EMPTY_FIND_MATCH_STATE
      let result = EMPTY_FIND_MATCH_STATE
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
        if (!cur || cur.matches.length === 0) return
        const idx = stepMatchIndex(cur.matches.length, cur.activeIndex, dir)
        const target = cur.matches[idx]
        if (!target) return
        view.dispatch(view.state.tr.setMeta(FIND_DECORATION_PLUGIN_KEY, { type: 'set-active', activeIndex: idx } satisfies FindPluginMeta).setSelection(TextSelection.create(view.state.doc, target.from, target.to)).setMeta('addToHistory', false))
        scrollActiveFindMatchIntoView(view)
        result = toPublicFindState(FIND_DECORATION_PLUGIN_KEY.getState(view.state))
      })
      return result
    }
    const setTaskChecked = (view: EditorView, checked: boolean | null): void => {
      const d = findEnclosingNodeDepth(view.state, 'list_item')
      if (d !== -1) view.dispatch(view.state.tr.setNodeAttribute(view.state.selection.$from.before(d), 'checked', checked))
    }
    const toggleListOrQuote = (kind: ListWrapKind): void => {
      const wrapKey = LIST_WRAP_COMMANDS[kind].key
      runAction((view, ctx) => {
        if (kind === 'blockquote') {
          if (findEnclosingNodeDepth(view.state, 'blockquote') !== -1) lift(view.state, view.dispatch)
          else ctx.get(commandsCtx).call(wrapKey)
          return
        }
        const cur = computeActiveState(view.state)
        const listItemType = listItemSchema.type(ctx)
        if (kind === 'bulletList') {
          if (cur.bulletList) liftListItem(listItemType)(view.state, view.dispatch)
          else if (cur.taskList) setTaskChecked(view, null)
          else if (cur.orderedList) {
            const d = findEnclosingNodeDepth(view.state, 'ordered_list')
            if (d !== -1) view.dispatch(view.state.tr.setNodeMarkup(view.state.selection.$from.before(d), bulletListSchema.type(ctx)))
          } else ctx.get(commandsCtx).call(wrapKey)
          return
        }
        if (kind === 'orderedList') {
          if (cur.orderedList) liftListItem(listItemType)(view.state, view.dispatch)
          else if (cur.bulletList || cur.taskList) {
            const d = findEnclosingNodeDepth(view.state, 'bullet_list')
            if (d !== -1) {
              const pos = view.state.selection.$from.before(d)
              let tr = view.state.tr.setNodeMarkup(pos, orderedListSchema.type(ctx))
              tr.doc.nodeAt(pos)?.forEach((child, offset) => {
                if (child.type.name === 'list_item' && child.attrs.checked !== null) tr = tr.setNodeAttribute(pos + 1 + offset, 'checked', null)
              })
              view.dispatch(tr)
            }
          } else ctx.get(commandsCtx).call(wrapKey)
          return
        }
        if (cur.taskList) { if (!liftListItem(listItemType)(view.state, view.dispatch)) setTaskChecked(view, null); return }
        if (cur.orderedList) {
          const d = findEnclosingNodeDepth(view.state, 'ordered_list')
          if (d !== -1) view.dispatch(view.state.tr.setNodeMarkup(view.state.selection.$from.before(d), bulletListSchema.type(ctx)))
          setTaskChecked(view, false)
        } else if (cur.bulletList || ctx.get(commandsCtx).call(wrapKey)) setTaskChecked(view, false)
      })
    }

    const replaceDocFromMarkdown = (nextMarkdown: string, mode: 'sync' | 'edit', preserveSelection = false): void => {
      if (destroyed || !editor) return
      preserveTrailingNewline = nextMarkdown.endsWith('\n')
      lastSerializedDoc = null
      if (mode === 'sync') lastSerialized = nextMarkdown
      let changedInView = false
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        const nextDoc = parseNextDoc(ctx.get(parserCtx), nextMarkdown)
        if (view.state.doc.eq(nextDoc)) { syncViewDomAttributes(view); return }
        const prevFrom = view.state.selection.from
        const dispatch = () => {
          let tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
          if (mode === 'sync') {
            tr = tr.setMeta('addToHistory', false).setSelection(
              preserveSelection ? resolvePreservedTextSelection(tr.doc, prevFrom) : resolvePreferredTextSelection(tr.doc, 'end'),
            )
          } else {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(Math.max(0, Math.min(prevFrom, tr.doc.content.size)))))
          }
          view.dispatch(tr)
          changedInView = true
        }
        if (mode === 'sync') { suppressUserChange = true; try { dispatch() } finally { suppressUserChange = false } }
        else dispatch()
      })
      if (mode === 'edit' && !changedInView && nextMarkdown !== lastSerialized) {
        lastSerialized = nextMarkdown
        if (hydrated) options.onUserMarkdownChange(nextMarkdown)
      }
      emitSelectionAndCursor()
    }

    const instance: MarkdownWysiwygEditorInstance = {
      toggleHeading: (level) => runAction((view, ctx) => {
        if (computeActiveState(view.state).headingLevel === level) setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
        else ctx.get(commandsCtx).call(wrapInHeadingCommand.key, level)
      }),
      toggleBold: () => runCmd(toggleStrongCommand.key),
      toggleItalic: () => runCmd(toggleEmphasisCommand.key),
      toggleStrike: () => runCmd(toggleStrikethroughCommand.key),
      toggleInlineCode: () => runCmd(toggleInlineCodeCommand.key),
      insertCodeBlock: (language = '') => runAction((view, ctx) => {
        if (computeActiveState(view.state).codeBlock) setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
        else ctx.get(commandsCtx).call(createCodeBlockCommand.key, language)
      }),
      insertCodeBlockWithLanguagePicker: () => runAction((view, ctx) => {
        const codeType = codeBlockSchema.type(ctx)
        if (findEnclosingNodeDepth(view.state, 'code_block') === -1) ctx.get(commandsCtx).call(createCodeBlockCommand.key, '')
        const depth = findEnclosingNodeDepth(view.state, 'code_block')
        if (depth === -1 || !options.onRequestCodeLanguagePicker) return
        const pos = view.state.selection.$from.before(depth)
        const node = view.state.doc.nodeAt(pos)
        const dom = view.nodeDOM(pos)
        const anchorEl = dom instanceof HTMLElement ? (dom.querySelector<HTMLElement>('.helmx-md-codeblock-lang-btn') ?? dom) : null
        if (anchorEl && node && node.type === codeType) {
          options.onRequestCodeLanguagePicker({ anchorEl, pos, language: typeof node.attrs.language === 'string' ? node.attrs.language : '' })
        }
      }),
      exitCodeBlock: () => { let ok = false; runAction((v) => { ok = exitCodeBlockInView(v) }); return ok },
      setCodeBlockLanguage: (pos, language) => runAction((view) => {
        const { state } = view
        let targetPos: number | null = pos !== undefined && pos >= 0 && pos < state.doc.content.size && state.doc.nodeAt(pos)?.type.name === 'code_block' ? pos : null
        if (targetPos === null) {
          const d = findEnclosingNodeDepth(state, 'code_block')
          if (d !== -1) targetPos = state.selection.$from.before(d)
        }
        const targetNode = targetPos !== null ? state.doc.nodeAt(targetPos) : null
        if (targetPos === null || !targetNode || targetNode.type.name !== 'code_block') return
        let tr = state.tr.setNodeMarkup(targetPos, undefined, { ...targetNode.attrs, language: language.trim() })
        const contentEnd = targetPos + targetNode.nodeSize - 1
        if (state.selection.from < targetPos + 1 || state.selection.to > contentEnd) tr = tr.setSelection(TextSelection.create(tr.doc, contentEnd))
        view.dispatch(tr)
        view.focus()
      }, false),
      toggleBulletList: () => toggleListOrQuote('bulletList'),
      toggleOrderedList: () => toggleListOrQuote('orderedList'),
      toggleTaskList: () => toggleListOrQuote('taskList'),
      toggleTaskItemChecked: () => { let ok = false; runAction((v) => { ok = toggleTaskItemCheckedInView(v) }); return ok },
      toggleBlockquote: () => toggleListOrQuote('blockquote'),
      insertAlert: (kind) => runAction((view, ctx) => {
        const { state } = view
        const paraType = paragraphSchema.type(ctx)
        const tagPara = paraType.create(null, [state.schema.text(`[!${kind.toUpperCase()}]`)])
        const alertNode = blockquoteSchema.type(ctx).create(null, [tagPara, paraType.create()])
        const { $from } = state.selection
        let tr = state.tr, insertPos: number
        if (state.selection.empty && $from.depth === 1 && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0) {
          insertPos = $from.before(1)
          tr = tr.replaceWith(insertPos, $from.after(1), alertNode)
        } else {
          tr = tr.replaceSelectionWith(alertNode, false)
          insertPos = Math.min(state.selection.from, tr.doc.content.size)
        }
        const caretPos = Math.min(insertPos + 1 + tagPara.nodeSize + 1, tr.doc.content.size)
        const resolved = tr.doc.resolve(caretPos)
        const sel = resolved.parent.isTextblock ? TextSelection.create(tr.doc, caretPos) : (Selection.findFrom(resolved, -1, true) ?? Selection.near(resolved, 1))
        view.dispatch(tr.setSelection(sel).scrollIntoView())
      }),
      insertHr: () => runCmd(insertHrCommand.key),
      setLink: (href, linkOptions?: MarkdownSetLinkOptions) => runAction((view, ctx) => {
        const trimmed = href.trim()
        const customText = linkOptions?.text?.trim() ?? ''
        const replaceText = linkOptions?.replaceText === true && customText !== ''
        const linkType = linkSchema.type(ctx)
        const { state } = view
        const { from, to, empty } = state.selection
        const range = !empty ? { from, to } : findMarkRange(state, from, linkType)
        if (trimmed === '') { if (range) view.dispatch(state.tr.removeMark(range.from, range.to, linkType)); return }
        const mark = linkType.create({ href: trimmed })
        if (range) {
          if (replaceText) {
            const preserved = empty ? state.doc.resolve(Math.min(range.from + 1, range.to)).marks().filter((m) => m.type !== linkType) : []
            replaceRangeWithLinkText(view, range.from, range.to, customText, [...preserved, mark])
          } else {
            view.dispatch(state.tr.removeMark(range.from, range.to, linkType).addMark(range.from, range.to, mark))
          }
          return
        }
        replaceRangeWithLinkText(view, from, to, customText || trimmed, [mark])
      }),
      getLinkContext: () => destroyed || !editor ? EMPTY_LINK_CONTEXT : editor.action((ctx) => {
        const { state } = ctx.get(editorViewCtx)
        const linkType = state.schema.marks.link
        const href = getActiveLinkHref(state, linkType)
        const { from, to, empty } = state.selection
        if (!empty) return { href, text: state.doc.textBetween(from, to, ' ', ''), hasSelection: true }
        const range = linkType ? findMarkRange(state, from, linkType) : null
        return { href, text: range ? state.doc.textBetween(range.from, range.to, ' ', '') : '', hasSelection: false }
      }),
      getSelectedText: () => destroyed || !editor ? '' : editor.action((ctx) => {
        const { state } = ctx.get(editorViewCtx)
        return state.selection.empty ? '' : state.doc.textBetween(state.selection.from, state.selection.to, '\n', '')
      }),
      setFindQuery: (params: MarkdownFindQuery & { readonly reveal?: boolean }) => {
        if (destroyed || !editor) return EMPTY_FIND_MATCH_STATE
        let result = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.dispatch(view.state.tr.setMeta(FIND_DECORATION_PLUGIN_KEY, { type: 'set-query', query: params.query, matchCase: params.matchCase, anchorPos: view.state.selection.from } satisfies FindPluginMeta).setMeta('addToHistory', false))
          const next = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          result = toPublicFindState(next)
          if (params.reveal !== false && next && next.activeIndex >= 0) revealFindMatch(view, next.matches[next.activeIndex])
        })
        return result
      },
      findNextMatch: () => stepFindMatch(1),
      findPrevMatch: () => stepFindMatch(-1),
      replaceCurrentMatch: (replacement) => {
        if (destroyed || !editor || !editable) return EMPTY_FIND_MATCH_STATE
        let result = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          if (!cur || cur.matches.length === 0 || cur.activeIndex < 0) { result = toPublicFindState(cur); return }
          const target = cur.matches[cur.activeIndex]
          if (!target) return
          const tr = (replacement === '' ? view.state.tr.delete(target.from, target.to) : view.state.tr.insertText(replacement, target.from, target.to))
            .setMeta(FIND_DECORATION_PLUGIN_KEY, { type: 'after-replace', anchorPos: target.from + replacement.length } satisfies FindPluginMeta)
          view.dispatch(tr)
          const next = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          result = toPublicFindState(next)
          if (next && next.activeIndex >= 0) revealFindMatch(view, next.matches[next.activeIndex])
        })
        return result
      },
      replaceAllMatches: (replacement) => {
        if (destroyed || !editor || !editable) return { replaced: 0, state: EMPTY_FIND_MATCH_STATE }
        let replaced = 0, stateResult = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          if (!cur || cur.matches.length === 0) { stateResult = toPublicFindState(cur); return }
          let tr = view.state.tr
          for (let i = cur.matches.length - 1; i >= 0; i -= 1) {
            const m = cur.matches[i]!
            tr = replacement === '' ? tr.delete(m.from, m.to) : tr.insertText(replacement, m.from, m.to)
          }
          replaced = cur.matches.length
          view.dispatch(tr.setMeta(FIND_DECORATION_PLUGIN_KEY, { type: 'after-replace', anchorPos: 0 } satisfies FindPluginMeta))
          stateResult = toPublicFindState(FIND_DECORATION_PLUGIN_KEY.getState(view.state))
        })
        return { replaced, state: stateResult }
      },
      clearFind: () => withView((view) => {
        const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
        if (cur && cur.query !== '') view.dispatch(view.state.tr.setMeta(FIND_DECORATION_PLUGIN_KEY, { type: 'clear' } satisfies FindPluginMeta).setMeta('addToHistory', false))
      }),
      insertImage: (attrs) => {
        const src = attrs.src.trim()
        if (src) runAction((view, ctx) => view.dispatch(view.state.tr.replaceSelectionWith(imageSchema.type(ctx).create({ src, alt: attrs.alt ?? '', title: attrs.title ?? '' }), false).scrollIntoView()))
      },
      insertLink: (attrs) => {
        const href = attrs.href.trim()
        if (href) runAction((view, ctx) => {
          const { doc, selection } = view.state
          const from = attrs.replaceBefore === undefined ? selection.from : resolveDeleteStartPos(doc, selection.from, Math.max(0, attrs.replaceBefore))
          replaceRangeWithLinkText(view, from, selection.to, attrs.text.trim() || href, [linkSchema.type(ctx).create({ href })])
        })
      },
      insertTable: (rows = 3, cols = 3) => runCmd(insertTableCommand.key, { row: rows, col: cols }),
      addTableRowBefore: () => addTableRow('before'),
      addTableRowAfter: () => addTableRow('after'),
      deleteTableRow: () => runTable((view) => {
        const rect = selectedRect(view.state)
        return rect.top === 0 ? false : rect.map.height <= 2 ? pmDeleteTable(view.state, view.dispatch) : deleteRow(view.state, view.dispatch)
      }),
      addTableColBefore: () => runTable((v) => addColumnBefore(v.state, v.dispatch)),
      addTableColAfter: () => runTable((v) => addColumnAfter(v.state, v.dispatch)),
      deleteTableCol: () => runTable((v) => selectedRect(v.state).map.width <= 1 ? pmDeleteTable(v.state, v.dispatch) : deleteColumn(v.state, v.dispatch)),
      setTableColumnAlignment: (alignment) => runTable((view) => {
        const rect = selectedRect(view.state)
        let tr = view.state.tr
        const seen = new Set<number>()
        for (let col = rect.left; col < rect.right; col += 1) {
          for (let row = 0; row < rect.map.height; row += 1) {
            const offset = rect.map.map[row * rect.map.width + col]
            if (offset === undefined || seen.has(offset)) continue
            seen.add(offset)
            const cellPos = rect.tableStart + offset
            if (tr.doc.nodeAt(cellPos)) tr = tr.setNodeAttribute(cellPos, 'alignment', alignment)
          }
        }
        if (!tr.docChanged) return false
        view.dispatch(tr)
        return true
      }),
      deleteTable: () => runTable((v) => pmDeleteTable(v.state, v.dispatch)),
      undo: () => runCmd(undoCommand.key),
      redo: () => runCmd(redoCommand.key),
      setEditable: (nextEditable) => { editable = nextEditable; withView((v) => v.setProps({ editable: () => editable })); syncCodeBlockControllers() },
      setPlaceholder: (nextPlaceholder) => { placeholder = nextPlaceholder; withView(syncViewDomAttributes) },
      setHighlightTemplateSlots: (enabled) => { if (highlightSlots !== enabled) { highlightSlots = enabled; withView((v) => v.dispatch(v.state.tr.setMeta(SLOT_DECORATION_PLUGIN_KEY, enabled))) } },
      setCodeBlockLabels: (nextLabels) => { codeBlockLabels = nextLabels; syncCodeBlockControllers() },
      setAlertLabels: (nextLabels) => {
        if (!alertLabelsEqual(alertLabels, nextLabels)) {
          alertLabels = nextLabels
          withView((v) => v.dispatch(v.state.tr.setMeta(ALERT_DECORATION_PLUGIN_KEY, nextLabels)))
        }
      },
      refreshCodeBlockPreviews: syncCodeBlockControllers,
      setControlAttributes: (nextAttrs) => { controlAttrs = { ...nextAttrs }; withView(syncViewDomAttributes) },
      setMarkdown: (nextMarkdown, setOptions?: MarkdownSetOptions) => replaceDocFromMarkdown(nextMarkdown, 'sync', setOptions?.preserveSelection === true),
      applyMarkdownEdit: (nextMarkdown) => replaceDocFromMarkdown(nextMarkdown, 'edit'),
      getCursorContext: () => destroyed || !editor ? EMPTY_CURSOR_CONTEXT : editor.action((ctx) => computeCursorContext(ctx.get(editorViewCtx).state)),
      replaceBeforeCursor: (deleteChars, insertFragment) => runAction((view) => {
        replaceRangeWithPlainFragment(view, resolveDeleteStartPos(view.state.doc, view.state.selection.from, Math.max(0, deleteChars)), view.state.selection.to, insertFragment, hardBreakStyle)
        view.focus()
      }, false),
      insertText: (fragment) => { if (fragment) runAction((view) => { replaceRangeWithPlainFragment(view, view.state.selection.from, view.state.selection.to, fragment, hardBreakStyle); view.focus() }, false) },
      replaceAllPlainText: (nextText) => {
        const normalized = nextText.replace(/\r\n?/g, '\n')
        preserveTrailingNewline = normalized.endsWith('\n')
        lastSerializedDoc = null
        runAction((view) => {
          const paraType = view.state.schema.nodes.paragraph
          if (!paraType) return
          const content = normalized === '' ? Fragment.from(paraType.create()) : buildPlainTextSlice(view.state.schema, normalized, hardBreakStyle === 'newline').content
          const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, content)
          view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView())
          view.focus()
        }, false)
      },
      focus: (pos) => withView((view) => {
        if (pos === 'start' || pos === 'end') view.dispatch(view.state.tr.setSelection(resolvePreferredTextSelection(view.state.doc, pos)).setMeta('addToHistory', false))
        for (const c of activeCodeBlockControllers) c.syncSelection(view.state)
        view.focus()
      }),
      focusTrailingParagraph: () => {
        if (destroyed || !editor || !editable) return false
        let handled = false
        withView((view) => {
          const { doc, schema } = view.state
          const last = doc.lastChild
          const paraType = schema.nodes.paragraph
          if (!paraType || !last || (last.type.name !== 'code_block' && last.type.name !== 'table' && last.type.name !== 'hr')) return
          const endPos = doc.content.size
          const tr = view.state.tr.insert(endPos, paraType.create())
          view.dispatch(tr.setSelection(TextSelection.create(tr.doc, endPos + 1)).scrollIntoView())
          view.focus()
          handled = true
        })
        if (handled) emitSelectionAndCursor()
        return handled
      },
      focusAtPoint: (point: MarkdownEditorFocusPoint, focusOptions?: MarkdownEditorFocusPointOptions) => {
        if (destroyed || !editor) return false
        let focused = false
        const isPreview = (node: ProseNode): boolean => {
          const lang = (typeof node.attrs.language === 'string' ? node.attrs.language : '').trim().toLowerCase().split(/\s+/)[0] ?? ''
          return lang !== '' && options.hasCodeBlockPreview?.(lang) === true
        }
        withView((view) => {
          const r = view.dom.getBoundingClientRect()
          let left = point.clientX, top = point.clientY
          if (r.width > 0 && r.height > 0) {
            const ix = Math.min(8, r.width / 2), iy = Math.min(4, r.height / 2)
            left = Math.max(r.left + ix, Math.min(r.right - ix, left))
            top = Math.max(r.top + iy, Math.min(r.bottom - iy, top))
          }
          const hit = view.posAtCoords({ left, top })
          if (!hit) return
          view.dispatch(view.state.tr.setSelection(resolvePointTextSelection(view.state.doc, hit.pos, focusOptions?.avoidCodeBlockPreview === true, isPreview)).setMeta('addToHistory', false))
          for (const c of activeCodeBlockControllers) c.syncSelection(view.state)
          view.focus()
          focused = true
        })
        if (focused) emitSelectionAndCursor()
        return focused
      },
      selectDomRange: (range) => {
        if (destroyed || !editor) return false
        let applied = false
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { startContainer, startOffset, endContainer, endOffset } = range
          if (!view.dom.contains(startContainer) || !view.dom.contains(endContainer)) return
          let from: number, to: number
          try { from = view.posAtDOM(startContainer, startOffset, 1); to = view.posAtDOM(endContainer, endOffset, -1) } catch { return }
          if (from < 0 || to < 0) return
          const selection = resolveDomRangeTextSelection(view.state.doc, from, to)
          if (selection === null) return
          // No `scrollIntoView()`: callers restore the viewport themselves after an async focus hand-off.
          view.dispatch(view.state.tr.setSelection(selection).setMeta('addToHistory', false))
          for (const c of activeCodeBlockControllers) c.syncSelection(view.state)
          view.focus()
          applied = true
        })
        if (applied) emitSelectionAndCursor()
        return applied
      },
      getActiveState: () => destroyed || !editor ? EMPTY_ACTIVE_STATE : editor.action((ctx) => computeActiveState(ctx.get(editorViewCtx).state)),
      getMarkdown: () => destroyed || !editor ? lastSerialized : editor.action((ctx) => serializeDoc(ctx.get(editorViewCtx).state.doc)),
      destroy: cleanupMountedEditor,
    }

    liveInstance = instance
    emitSelectionAndCursor()
    return instance
  } catch (err) {
    cleanupMountedEditor()
    throw err
  }
}

const _assertRuntimeContract: MarkdownEditorRuntime = { createMarkdownWysiwygEditor }
void _assertRuntimeContract
