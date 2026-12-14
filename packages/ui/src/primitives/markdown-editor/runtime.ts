/**
 * Dynamically imported Headless Milkdown WYSIWYG Markdown runtime for `@helmx/ui`.
 *
 * Sole lazy entry of this directory (`runtime-bridge.mjs` → `import('./runtime.js')`): it is the only
 * module allowed to pull `@milkdown/core` + CommonMark + GFM + History + ProseMirror and the sibling
 * modules that need `@milkdown/prose/*` / `highlight.js`, so the editor engine and syntax highlighter
 * stay code-split in async chunks (`vendor-milkdown` / `vendor-markdown`) and never enter initial app
 * or server bundles. Markdown round-trip fidelity lives in `./round-trip.js`, highlight spans in
 * `./code-highlight.js`, NodeViews in `./code-block-node-view.js` / `./image-node-view.js`.
 *
 * Owns the editor factory, selection/cursor state, plain-text slices, DOM attribute sync and the
 * decoration plugins:
 * 1. GitHub Alert (`.helmx-md-alert--*`) and `{{...}}` slot pill decorations;
 * 2. `promptSafe` + `hardBreakStyle: 'newline'` editor wiring (raw HTML disabled, single-break Enter,
 *    plain multi-line paste) with trailing newline fidelity on serialize;
 * 3. Unified `code_block` / `image` NodeViews bound to host callbacks (preview slots, language
 *    picker, resolved image loading).
 */
import { findTemplateSlotOccurrences } from '@helmx/protocol/browser'
import {
  Editor,
  commandsCtx,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  parserCtx,
  remarkPluginsCtx,
  remarkStringifyOptionsCtx,
  rootCtx,
  serializerCtx,
  type CmdKey,
} from '@milkdown/core'
import {
  blockquoteSchema,
  bulletListSchema,
  codeBlockSchema,
  commonmark,
  createCodeBlockCommand,
  hardbreakAttr,
  hardbreakSchema,
  imageSchema,
  insertHrCommand,
  linkSchema,
  listItemSchema,
  orderedListSchema,
  paragraphSchema,
  remarkPreserveEmptyLinePlugin,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from '@milkdown/preset-commonmark'
import {
  addRowWithAlignment,
  extendListItemSchemaForTask,
  gfm,
  insertTableCommand,
  toggleStrikethroughCommand,
} from '@milkdown/preset-gfm'
import { history, redoCommand, undoCommand } from '@milkdown/plugin-history'
import { $prose } from '@milkdown/utils'
import { lift, setBlockType } from '@milkdown/prose/commands'
import { Fragment, Slice, type MarkType, type Node as ProseNode, type ResolvedPos, type Schema } from '@milkdown/prose/model'
import { liftListItem } from '@milkdown/prose/schema-list'
import { type EditorState, Plugin, PluginKey, Selection, TextSelection } from '@milkdown/prose/state'
import {
  addColumnAfter,
  addColumnBefore,
  deleteColumn,
  deleteRow,
  deleteTable as pmDeleteTable,
  isInTable,
  selectedRect,
} from '@milkdown/prose/tables'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view'
import type {
  CodeBlockLabels,
  CodeBlockPreviewSlot,
  GitHubAlertKind,
  MarkdownControlAttributes,
  MarkdownEditorActiveState,
  MarkdownEditorCursorContext,
  MarkdownEditorFocusPoint,
  MarkdownEditorFocusPointOptions,
  MarkdownEditorLinkContext,
  MarkdownEditorRuntime,
  MarkdownEditorTableState,
  MarkdownFindMatchState,
  MarkdownFindQuery,
  MarkdownHardBreakStyle,
  MarkdownSetLinkOptions,
  MarkdownSetOptions,
  MarkdownTableAlignment,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
} from './types.js'
import {
  findClosestMatchIndex,
  findLiteralRangesInText,
  isFindShortcut,
  isPlainPasteShortcut,
  isReplaceShortcut,
  stepMatchIndex,
  type TextMatchRange,
} from './find-replace.js'
import {
  createCodeBlockNodeView,
  type CodeBlockNodeViewController,
} from './code-block-node-view.js'
import { buildCodeBlockHighlightDecorations } from './code-highlight.js'
import { createResolvedImageNodeView } from './image-node-view.js'
import { isStrictModModifier, resolveEditorShortcutKeyLower } from './config.js'
import {
  hasSemanticRichHtml,
  isSingleHttpUrl,
  looksLikeMarkdownText,
  postProcessSerializedMarkdown,
  preProcessMarkdownForParse,
  remarkDisableRawHtml,
  restoreSlotsInMdast,
  type MdastLikeNode,
} from './round-trip.js'

const DEFAULT_CODE_BLOCK_LABELS: CodeBlockLabels = Object.freeze({
  enableWrap: 'Wrap lines',
  disableWrap: 'Disable line wrap',
  copy: 'Copy code',
  copied: 'Copied',
  editCode: 'Code',
  collapseCode: 'Preview',
  selectLanguage: 'Select code block language',
})

const REMARK_STRINGIFY_OPTIONS = {
  bullet: '-' as const,
  emphasis: '*' as const,
  strong: '*' as const,
  fences: true,
  listItemIndent: 'one' as const,
  rule: '-' as const,
}

const STRUCTURED_BLOCK_NODE_NAMES: ReadonlySet<string> = new Set([
  'list_item',
  'blockquote',
  'code_block',
  'table',
  'table_row',
  'table_cell',
  'table_header',
])

const GITHUB_ALERT_CLASSES = {
  note: 'helmx-md-alert helmx-md-alert--note',
  tip: 'helmx-md-alert helmx-md-alert--tip',
  important: 'helmx-md-alert helmx-md-alert--important',
  warning: 'helmx-md-alert helmx-md-alert--warning',
  caution: 'helmx-md-alert helmx-md-alert--caution',
} as const

const GITHUB_ALERT_PREFIX_RE = /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=[ \t]*(?:\n|$))/i

const MARK_COMMAND_SPEC = {
  bold: { markName: 'strong', cmd: toggleStrongCommand },
  italic: { markName: 'emphasis', cmd: toggleEmphasisCommand },
  strike: { markName: 'strike_through', cmd: toggleStrikethroughCommand },
  inlineCode: { markName: 'inlineCode', cmd: toggleInlineCodeCommand },
} as const

type ListWrapKind = 'bulletList' | 'orderedList' | 'taskList' | 'blockquote'

const LIST_WRAP_COMMAND_SPEC: Record<ListWrapKind, { wrapCmd: { key: CmdKey<unknown> } }> = {
  bulletList: { wrapCmd: wrapInBulletListCommand },
  orderedList: { wrapCmd: wrapInOrderedListCommand },
  taskList: { wrapCmd: wrapInBulletListCommand },
  blockquote: { wrapCmd: wrapInBlockquoteCommand },
}

export const EMPTY_ACTIVE_STATE: MarkdownEditorActiveState = Object.freeze({
  headingLevel: 0,
  bold: false,
  italic: false,
  strike: false,
  inlineCode: false,
  codeBlock: false,
  codeBlockLanguage: '',
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  linkHref: null,
  table: null,
})

export const EMPTY_CURSOR_CONTEXT: MarkdownEditorCursorContext = Object.freeze({
  textBeforeCursor: '',
  textAfterCursor: '',
  hasSelection: false,
  hasTextSelection: false,
  isAtDocStart: true,
  isAtDocEnd: true,
  inStructuredBlock: false,
})

/**
 * Prefer a TextSelection at the first/last textblock so hydrating, syncing, or focusing a document
 * that starts/ends with an atom block (e.g. `---` horizontal rule or image) places a text caret
 * instead of a NodeSelection (which triggers `.ProseMirror-selectednode` and causes the first
 * keystroke to replace the atom node). Falls back to `Selection.atStart/atEnd` only when the
 * document contains no textblocks at all.
 */
function resolvePreferredTextSelection(doc: ProseNode, edge: 'start' | 'end'): Selection {
  if (edge === 'start') {
    return Selection.findFrom(doc.resolve(0), 1, true) ?? Selection.atStart(doc)
  }
  return Selection.findFrom(doc.resolve(doc.content.size), -1, true) ?? Selection.atEnd(doc)
}

function resolvePreservedTextSelection(doc: ProseNode, prevFrom: number): Selection {
  const clampedPos = Math.max(0, Math.min(prevFrom, doc.content.size))
  const resolved = doc.resolve(clampedPos)
  if (resolved.parent.isTextblock) {
    return TextSelection.create(doc, clampedPos)
  }
  return (
    Selection.findFrom(resolved, -1, true) ??
    Selection.findFrom(resolved, 1, true) ??
    resolvePreferredTextSelection(doc, 'end')
  )
}

function findEnclosingPreviewCodeBlockDepth(
  $pos: ResolvedPos,
  isPreviewCodeBlock: (node: ProseNode) => boolean,
): number {
  for (let depth = $pos.depth; depth >= 1; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.name === 'code_block' && isPreviewCodeBlock(node)) {
      return depth
    }
  }
  return -1
}

function findNonPreviewTextSelection(
  doc: ProseNode,
  startPos: number,
  dir: 1 | -1,
  isPreviewCodeBlock: (node: ProseNode) => boolean,
): Selection | null {
  let cursor = Math.max(0, Math.min(startPos, doc.content.size))
  for (let guard = 0; guard < 128; guard += 1) {
    const found = Selection.findFrom(doc.resolve(cursor), dir, true)
    if (found === null) return null
    const previewDepth = findEnclosingPreviewCodeBlockDepth(found.$from, isPreviewCodeBlock)
    if (previewDepth === -1) return found
    cursor = dir === 1 ? found.$from.after(previewDepth) : found.$from.before(previewDepth)
  }
  return null
}

function resolvePointTextSelection(
  doc: ProseNode,
  rawPos: number,
  avoidCodeBlockPreview: boolean,
  isPreviewCodeBlock: (node: ProseNode) => boolean,
): Selection {
  const clampedPos = Math.max(0, Math.min(rawPos, doc.content.size))
  const resolved = doc.resolve(clampedPos)
  if (resolved.parent.isTextblock) {
    const previewDepth = avoidCodeBlockPreview
      ? findEnclosingPreviewCodeBlockDepth(resolved, isPreviewCodeBlock)
      : -1
    if (previewDepth === -1) {
      return TextSelection.create(doc, clampedPos)
    }
    return (
      findNonPreviewTextSelection(doc, resolved.after(previewDepth), 1, isPreviewCodeBlock) ??
      findNonPreviewTextSelection(doc, resolved.before(previewDepth), -1, isPreviewCodeBlock) ??
      TextSelection.create(doc, clampedPos)
    )
  }
  if (avoidCodeBlockPreview) {
    return (
      findNonPreviewTextSelection(doc, clampedPos, 1, isPreviewCodeBlock) ??
      findNonPreviewTextSelection(doc, clampedPos, -1, isPreviewCodeBlock) ??
      Selection.findFrom(resolved, 1, true) ??
      Selection.findFrom(resolved, -1, true) ??
      resolvePreferredTextSelection(doc, 'start')
    )
  }
  return (
    Selection.findFrom(resolved, 1, true) ??
    Selection.findFrom(resolved, -1, true) ??
    resolvePreferredTextSelection(doc, 'start')
  )
}

function isDocVisuallyEmpty(doc: ProseNode): boolean {
  return (
    doc.childCount === 1 &&
    doc.firstChild !== null &&
    doc.firstChild.type.name === 'paragraph' &&
    doc.firstChild.content.size === 0
  )
}

/**
 * CommonMark trims trailing ASCII spaces on paragraphs; restore them in prompt-safe
 * composer mode so programmatic prefills like `setDraft('/btw ')` keep the trailing space.
 * Only applies when `markdown` does not end with a newline (the last block is the open paragraph).
 */
function restoreTrailingSpaces(doc: ProseNode, markdown: string): ProseNode {
  const trailingSpaces = /([ ]+)$/.exec(markdown)?.[1]
  const lastIdx = doc.childCount - 1
  const lastBlock = lastIdx >= 0 ? doc.child(lastIdx) : null
  if (
    trailingSpaces === undefined ||
    lastBlock === null ||
    lastBlock.type.name !== 'paragraph' ||
    lastBlock.textContent.endsWith(trailingSpaces)
  ) {
    return doc
  }
  const paddedParagraph = lastBlock.copy(
    lastBlock.content.append(Fragment.from(doc.type.schema.text(trailingSpaces))),
  )
  return doc.copy(doc.content.replaceChild(lastIdx, paddedParagraph))
}

function isMarkActive(state: EditorState, markType: MarkType | undefined): boolean {
  if (markType === undefined) return false
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const marks = state.storedMarks ?? $from.marks()
    return Boolean(markType.isInSet(marks))
  }
  return state.doc.rangeHasMark(from, to, markType)
}

function getActiveLinkHref(state: EditorState, linkType: MarkType | undefined): string | null {
  if (linkType === undefined) return null
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const mark = linkType.isInSet(state.storedMarks ?? $from.marks())
    if (mark !== undefined && mark !== null) {
      return typeof mark.attrs.href === 'string' ? mark.attrs.href : ''
    }
    return null
  }
  let href: string | null = null
  state.doc.nodesBetween(from, to, (node) => {
    if (href !== null) return false
    const mark = linkType.isInSet(node.marks)
    if (mark !== undefined && mark !== null) {
      href = typeof mark.attrs.href === 'string' ? mark.attrs.href : ''
      return false
    }
    return true
  })
  return href
}

function computeTableState(state: EditorState): MarkdownEditorTableState | null {
  if (!isInTable(state)) return null
  try {
    const rect = selectedRect(state)
    const headerPos = rect.tableStart + rect.map.positionAt(0, rect.left, rect.table)
    const headerCell = state.doc.nodeAt(headerPos)
    const rawAlign = headerCell?.attrs?.alignment
    const alignment: MarkdownTableAlignment =
      rawAlign === 'center' || rawAlign === 'right' ? rawAlign : 'left'
    return {
      inTable: true,
      inHeaderRow: rect.top === 0,
      rowCount: rect.map.height,
      colCount: rect.map.width,
      alignment,
    }
  } catch {
    return null
  }
}

function computeActiveState(state: EditorState | undefined): MarkdownEditorActiveState {
  if (!state?.selection) return EMPTY_ACTIVE_STATE
  const { $from } = state.selection
  let headingLevel: 0 | 1 | 2 | 3 = 0
  let codeBlock = false
  let codeBlockLanguage = ''
  let blockquote = false
  let bulletList = false
  let orderedList = false
  let taskList = false
  let sawListContainer = false

  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const node = $from.node(depth)
    const name = node.type.name
    if (name === 'heading' && headingLevel === 0) {
      const level = Number(node.attrs.level)
      if (level === 1 || level === 2 || level === 3) {
        headingLevel = level
      }
    } else if (name === 'code_block' && !codeBlock) {
      codeBlock = true
      codeBlockLanguage = typeof node.attrs.language === 'string' ? node.attrs.language : ''
    } else if (name === 'blockquote') {
      blockquote = true
    } else if (name === 'list_item' && !sawListContainer) {
      if (node.attrs.checked !== null && node.attrs.checked !== undefined) {
        taskList = true
      }
    } else if (name === 'bullet_list' && !sawListContainer) {
      sawListContainer = true
      if (!taskList) bulletList = true
    } else if (name === 'ordered_list' && !sawListContainer) {
      sawListContainer = true
      orderedList = true
    }
  }

  const marks = state.schema.marks
  return {
    headingLevel,
    bold: isMarkActive(state, marks[MARK_COMMAND_SPEC.bold.markName]),
    italic: isMarkActive(state, marks[MARK_COMMAND_SPEC.italic.markName]),
    strike: isMarkActive(state, marks[MARK_COMMAND_SPEC.strike.markName]),
    inlineCode: isMarkActive(state, marks[MARK_COMMAND_SPEC.inlineCode.markName]),
    codeBlock,
    codeBlockLanguage,
    bulletList,
    orderedList,
    taskList,
    blockquote,
    linkHref: getActiveLinkHref(state, marks.link),
    table: computeTableState(state),
  }
}

const LEAF_TEXT_SERIALIZER = (leaf: ProseNode): string =>
  leaf.type.name === 'hardbreak' ? '\n' : '\uFFFC'

function computeCursorContext(state: EditorState | undefined): MarkdownEditorCursorContext {
  if (!state?.selection) return EMPTY_CURSOR_CONTEXT
  const { from, to, empty, $from } = state.selection
  let inStructuredBlock = false
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if (STRUCTURED_BLOCK_NODE_NAMES.has($from.node(depth).type.name)) {
      inStructuredBlock = true
      break
    }
  }
  const textBeforeCursor = state.doc.textBetween(0, from, '\n', LEAF_TEXT_SERIALIZER)
  const textAfterCursor = state.doc.textBetween(to, state.doc.content.size, '\n', LEAF_TEXT_SERIALIZER)
  const startPos = Selection.atStart(state.doc).from
  const endPos = Selection.atEnd(state.doc).to
  const hasTextSelection = !empty && state.doc.textBetween(from, to, '\n', '').trim() !== ''
  return {
    textBeforeCursor,
    textAfterCursor,
    hasSelection: !empty,
    hasTextSelection,
    isAtDocStart: empty && from <= startPos,
    isAtDocEnd: empty && to >= endPos,
    inStructuredBlock,
  }
}

function resolveDeleteStartPos(doc: ProseNode, cursorPos: number, deleteChars: number): number {
  if (deleteChars <= 0) return cursorPos
  const $cursor = doc.resolve(cursorPos)
  const blockStart = $cursor.start()
  if (cursorPos - blockStart >= deleteChars) {
    const candidatePos = cursorPos - deleteChars
    const textSlice = doc.textBetween(candidatePos, cursorPos, '\n', LEAF_TEXT_SERIALIZER)
    if (textSlice.length === deleteChars) {
      return candidatePos
    }
  }

  let low = 0
  let high = cursorPos
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    const len = doc.textBetween(mid, cursorPos, '\n', LEAF_TEXT_SERIALIZER).length
    if (len >= deleteChars) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return Math.max(1, low - 1)
}

function buildPlainTextSlice(pmSchema: Schema, rawText: string, newlineAsHardbreak: boolean): Slice {
  const normalized = rawText.replace(/\r\n?/g, '\n')
  const paragraphType = pmSchema.nodes.paragraph
  const hardbreakType = pmSchema.nodes.hardbreak
  if (!paragraphType) {
    return new Slice(Fragment.from(pmSchema.text(normalized)), 0, 0)
  }

  if (!newlineAsHardbreak) {
    const paragraphs = normalized.split('\n').map((line) =>
      paragraphType.create(null, line.length > 0 ? [pmSchema.text(line)] : []),
    )
    return new Slice(Fragment.fromArray(paragraphs), 1, 1)
  }

  const blocks = normalized.split(/\n{2,}/)
  const paragraphs = blocks.map((block) => {
    const lines = block.split('\n')
    const inlineNodes: ProseNode[] = []
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (i > 0 && hardbreakType !== undefined) {
        inlineNodes.push(hardbreakType.create({ isInline: true }))
      }
      if (line.length > 0) {
        inlineNodes.push(pmSchema.text(line))
      }
    }
    return paragraphType.create(null, inlineNodes)
  })
  return new Slice(Fragment.fromArray(paragraphs), 1, 1)
}

function replaceRangeWithPlainFragment(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  hardBreakStyle: MarkdownHardBreakStyle,
): void {
  const { state } = view
  const normalized = text.replace(/\r\n?/g, '\n')
  const inCodeBlock = findEnclosingNodeDepth(state, 'code_block') !== -1

  if (normalized === '') {
    if (from !== to) {
      const tr = state.tr.delete(from, to)
      view.dispatch(tr.scrollIntoView())
    }
    return
  }

  if (inCodeBlock || !normalized.includes('\n')) {
    let tr = state.tr.insertText(normalized, from, to)
    const endPos = from + normalized.length
    tr = tr.setSelection(TextSelection.create(tr.doc, endPos))
    view.dispatch(tr.scrollIntoView())
    return
  }

  const slice = buildPlainTextSlice(state.schema, normalized, hardBreakStyle === 'newline')
  const tr = state.tr.replaceRange(from, to, slice)
  view.dispatch(tr.scrollIntoView())
}

function buildTemplateSlotDecorations(doc: ProseNode, enabled: boolean): DecorationSet {
  if (!enabled) return DecorationSet.empty
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') return false
    if (!node.isText || typeof node.text !== 'string' || !node.text.includes('{{')) return true
    if (node.marks.some((mark) => mark.type.name === 'inlineCode')) return true
    const occs = findTemplateSlotOccurrences(node.text)
    for (const occ of occs) {
      decorations.push(
        Decoration.inline(pos + occ.from, pos + occ.to, {
          class: 'helmx-md-slot-pill',
          'data-slot-kind': occ.kind,
          ...(occ.format !== undefined ? { 'data-slot-format': occ.format } : {}),
        }),
      )
    }
    return true
  })
  return decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}

function buildGitHubAlertDecorations(doc: ProseNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') return false
    if (node.type.name === 'blockquote') {
      const firstChild = node.firstChild
      if (firstChild !== null && firstChild.type.name === 'paragraph') {
        const match = GITHUB_ALERT_PREFIX_RE.exec(firstChild.textContent)
        if (match !== null) {
          const kind = match[1]!.toLowerCase() as GitHubAlertKind
          decorations.push(
            Decoration.node(pos, pos + node.nodeSize, {
              class: GITHUB_ALERT_CLASSES[kind],
              'data-alert-type': kind,
            }),
          )
        }
      }
    }
    return true
  })
  return decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}

function findEnclosingNodeDepth(state: EditorState, nodeName: string): number {
  const { $from } = state.selection
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if ($from.node(depth).type.name === nodeName) return depth
  }
  return -1
}

function findMarkRange(
  state: EditorState,
  pos: number,
  markType: MarkType,
): { from: number; to: number } | null {
  const $pos = state.doc.resolve(pos)
  const parent = $pos.parent
  const parentStart = $pos.start()
  const segments: Array<{ from: number; to: number; mark: ReturnType<MarkType['isInSet']> }> = []
  parent.forEach((child, offset) => {
    segments.push({
      from: parentStart + offset,
      to: parentStart + offset + child.nodeSize,
      mark: markType.isInSet(child.marks),
    })
  })

  let hitIdx = -1
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (seg.mark && seg.from <= pos && pos <= seg.to) {
      hitIdx = i
      break
    }
  }
  if (hitIdx === -1) return null

  const targetMark = segments[hitIdx]!.mark!
  let startIdx = hitIdx
  while (startIdx > 0) {
    const prev = segments[startIdx - 1]!
    if (prev.mark && prev.mark.eq(targetMark)) startIdx -= 1
    else break
  }
  let endIdx = hitIdx
  while (endIdx + 1 < segments.length) {
    const next = segments[endIdx + 1]!
    if (next.mark && next.mark.eq(targetMark)) endIdx += 1
    else break
  }
  return { from: segments[startIdx]!.from, to: segments[endIdx]!.to }
}

function findMatchesInProseDoc(
  doc: ProseNode,
  query: string,
  matchCase: boolean,
): TextMatchRange[] {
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
        for (let i = 0; i < child.text.length; i += 1) {
          posMap.push(childPos + i)
        }
      } else {
        text += '\uFFFC'
        posMap.push(childPos)
      }
    })
    if (text === '') return false
    const ranges = findLiteralRangesInText(text, query, matchCase)
    for (const r of ranges) {
      const pmFrom = posMap[r.from]
      const pmLastCharPos = posMap[r.to - 1]
      if (pmFrom !== undefined && pmLastCharPos !== undefined) {
        results.push({ from: pmFrom, to: pmLastCharPos + 1 })
      }
    }
    return false
  })
  return results
}

interface FindPluginState {
  readonly query: string
  readonly matchCase: boolean
  readonly matches: ReadonlyArray<TextMatchRange>
  readonly activeIndex: number
  readonly decorations: DecorationSet
}

type FindPluginMeta =
  | { readonly type: 'set-query'; readonly query: string; readonly matchCase: boolean; readonly anchorPos: number }
  | { readonly type: 'set-active'; readonly activeIndex: number }
  | { readonly type: 'after-replace'; readonly anchorPos: number }
  | { readonly type: 'clear' }

const EMPTY_FIND_STATE: FindPluginState = Object.freeze({
  query: '',
  matchCase: false,
  matches: [],
  activeIndex: -1,
  decorations: DecorationSet.empty,
})

const EMPTY_FIND_MATCH_STATE: MarkdownFindMatchState = Object.freeze({
  count: 0,
  activeIndex: -1,
})

const EMPTY_LINK_CONTEXT: MarkdownEditorLinkContext = Object.freeze({
  href: null,
  text: '',
  hasSelection: false,
})

function buildFindDecorations(
  doc: ProseNode,
  matches: ReadonlyArray<TextMatchRange>,
  activeIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty
  const decos: Decoration[] = []
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]!
    if (m.from >= 0 && m.to <= doc.content.size && m.to > m.from) {
      decos.push(
        Decoration.inline(m.from, m.to, {
          class:
            i === activeIndex
              ? 'helmx-md-find-match helmx-md-find-match--active'
              : 'helmx-md-find-match',
        }),
      )
    }
  }
  return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty
}

function toPublicFindState(state: FindPluginState | undefined): MarkdownFindMatchState {
  if (state === undefined || state.matches.length === 0) return EMPTY_FIND_MATCH_STATE
  return { count: state.matches.length, activeIndex: state.activeIndex }
}

function createNoopDestroyedInstance(initialMarkdown: string): MarkdownWysiwygEditorInstance {
  const noop = (): void => {}
  return {
    toggleHeading: noop,
    toggleBold: noop,
    toggleItalic: noop,
    toggleStrike: noop,
    toggleInlineCode: noop,
    insertCodeBlock: noop,
    insertCodeBlockWithLanguagePicker: noop,
    exitCodeBlock: () => false,
    setCodeBlockLanguage: noop,
    toggleBulletList: noop,
    toggleOrderedList: noop,
    toggleTaskList: noop,
    toggleTaskItemChecked: () => false,
    toggleBlockquote: noop,
    insertAlert: noop,
    insertHr: noop,
    setLink: noop,
    getLinkContext: () => EMPTY_LINK_CONTEXT,
    getSelectedText: () => '',
    setFindQuery: () => EMPTY_FIND_MATCH_STATE,
    findNextMatch: () => EMPTY_FIND_MATCH_STATE,
    findPrevMatch: () => EMPTY_FIND_MATCH_STATE,
    replaceCurrentMatch: () => EMPTY_FIND_MATCH_STATE,
    replaceAllMatches: () => ({ replaced: 0, state: EMPTY_FIND_MATCH_STATE }),
    clearFind: noop,
    insertImage: noop,
    insertLink: noop,
    insertTable: noop,
    addTableRowBefore: () => false,
    addTableRowAfter: () => false,
    deleteTableRow: () => false,
    addTableColBefore: () => false,
    addTableColAfter: () => false,
    deleteTableCol: () => false,
    setTableColumnAlignment: () => false,
    deleteTable: () => false,
    undo: noop,
    redo: noop,
    setEditable: noop,
    setPlaceholder: noop,
    setHighlightTemplateSlots: noop,
    setCodeBlockLabels: noop,
    refreshCodeBlockPreviews: noop,
    setControlAttributes: noop,
    setMarkdown: noop,
    applyMarkdownEdit: noop,
    getCursorContext: () => EMPTY_CURSOR_CONTEXT,
    replaceBeforeCursor: noop,
    insertText: noop,
    replaceAllPlainText: noop,
    focus: noop,
    focusAtPoint: () => false,
    getActiveState: () => EMPTY_ACTIVE_STATE,
    getMarkdown: () => initialMarkdown,
    destroy: noop,
  }
}

const INTERACTION_PLUGIN_KEY = new PluginKey('helmx-md-editor-interaction')
const SLOT_DECORATION_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-slot-decorations')
const CODE_HIGHLIGHT_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-code-highlight')
const ALERT_DECORATION_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-alert-decorations')
const FIND_DECORATION_PLUGIN_KEY = new PluginKey<FindPluginState>('helmx-md-find-decorations')

// In `promptSafe` mode (Composer / system prompts), raw HTML parsing is disabled, so emitting
// `<br />` empty-line placeholders would leak literal `<br />` into prompts and fail to fold back.
const commonmarkWithoutEmptyLineBr = commonmark.filter(
  (plugin) => !(remarkPreserveEmptyLinePlugin as readonly unknown[]).includes(plugin),
)

// CommonMark natively represents empty bullet/ordered list items (`-` / `1.`) without Milkdown's
// `<br />` empty-paragraph placeholder. Chain on top of GFM's `extendListItemSchemaForTask` so
// task-list `checked` handling stays intact and empty `- [ ] <br />` preserves its checkbox per GFM 5.3.
const cleanEmptyListItemSchema = extendListItemSchemaForTask.extendSchema((prev) => (ctx) => {
  const base = prev(ctx)
  return {
    ...base,
    toMarkdown: {
      ...base.toMarkdown,
      runner: (state, node) => {
        if (
          node.attrs.checked == null &&
          node.childCount === 1 &&
          node.firstChild !== null &&
          node.firstChild.type.name === 'paragraph' &&
          node.firstChild.content.size === 0
        ) {
          state.addNode('listItem', [], undefined, {
            spread: node.attrs.spread,
          })
          return
        }
        base.toMarkdown.runner(state, node)
      },
    },
  }
})

function createTableNodeView(node: ProseNode, ownerDocument: Document) {
  const wrap = ownerDocument.createElement('div')
  wrap.className = 'helmx-md-table-wrap'
  const table = ownerDocument.createElement('table')
  const tbody = ownerDocument.createElement('tbody')
  table.appendChild(tbody)
  wrap.appendChild(table)

  return {
    dom: wrap,
    contentDOM: tbody,
    update(updatedNode: ProseNode): boolean {
      return updatedNode.type === node.type
    },
    ignoreMutation(mutation: { type: string; target: Node }): boolean {
      return (
        mutation.type === 'attributes' &&
        (mutation.target === wrap || mutation.target === table)
      )
    },
  }
}

function hasImageClipboardPayload(dt: DataTransfer | null): boolean {
  if (!dt) return false
  for (const file of Array.from(dt.files ?? [])) {
    if (file.type.startsWith('image/')) return true
  }
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) return true
  }
  return false
}

function syncDomAttributes(
  dom: HTMLElement,
  params: {
    isEmpty: boolean
    placeholder?: string
  } & MarkdownControlAttributes,
): void {
  if (params.isEmpty) dom.setAttribute('data-empty', 'true')
  else dom.removeAttribute('data-empty')

  if (params.placeholder && params.placeholder !== '') {
    dom.setAttribute('data-placeholder', params.placeholder)
  } else {
    dom.removeAttribute('data-placeholder')
  }

  if (params.controlId && params.controlId !== '') dom.setAttribute('id', params.controlId)
  else dom.removeAttribute('id')

  if (params.ariaLabel && params.ariaLabel !== '') dom.setAttribute('aria-label', params.ariaLabel)
  else dom.removeAttribute('aria-label')

  if (params.ariaDescribedBy && params.ariaDescribedBy !== '') {
    dom.setAttribute('aria-describedby', params.ariaDescribedBy)
  } else {
    dom.removeAttribute('aria-describedby')
  }

  if (params.ariaInvalid) dom.setAttribute('aria-invalid', 'true')
  else dom.removeAttribute('aria-invalid')

  if (params.ariaRequired) dom.setAttribute('aria-required', 'true')
  else dom.removeAttribute('aria-required')
}

export async function createMarkdownWysiwygEditor(
  options: MarkdownWysiwygEditorOptions,
): Promise<MarkdownWysiwygEditorInstance> {
  if (options.signal?.aborted) {
    return createNoopDestroyedInstance(options.initialMarkdown)
  }

  const promptSafe = options.promptSafe === true
  const hardBreakStyle: MarkdownHardBreakStyle = options.hardBreakStyle ?? 'backslash'

  let destroyed = false
  let cleanedUp = false
  let hydrated = false
  let suppressUserChange = false
  let editable = options.editable ?? true
  let highlightSlots = options.highlightTemplateSlots === true
  let placeholder = options.placeholder
  let codeBlockLabels: CodeBlockLabels = options.codeBlockLabels ?? DEFAULT_CODE_BLOCK_LABELS
  let controlAttrs: MarkdownControlAttributes = {
    controlId: options.controlId,
    ariaLabel: options.ariaLabel,
    ariaDescribedBy: options.ariaDescribedBy,
    ariaInvalid: options.ariaInvalid,
    ariaRequired: options.ariaRequired,
  }
  let preserveTrailingNewline = options.initialMarkdown.endsWith('\n')
  let lastSerialized = options.initialMarkdown

  let activeSlotRestoreMap = new Map<string, string>()
  let activeNoncePrefix = 'HELMXSLOTTOKEN'

  const prepareMarkdownForParse = (raw: string): string => {
    const pre = preProcessMarkdownForParse(raw, { promptSafe, hardBreakStyle })
    activeSlotRestoreMap = pre.slotRestoreMap
    activeNoncePrefix = pre.noncePrefix
    return pre.markdown
  }

  /**
   * Shared parse step of `setMarkdown` / `applyMarkdownEdit`: the slot restore map is
   * single-use per parse, and prompt-safe prefills keep their trailing spaces.
   */
  const parseNextDoc = (
    mdParser: (markdown: string) => ProseNode,
    nextMarkdown: string,
  ): ProseNode => {
    let nextDoc: ProseNode
    try {
      nextDoc = mdParser(prepareMarkdownForParse(nextMarkdown))
    } finally {
      activeSlotRestoreMap = new Map()
    }
    return promptSafe && !nextMarkdown.endsWith('\n')
      ? restoreTrailingSpaces(nextDoc, nextMarkdown)
      : nextDoc
  }

  /** Re-applies `data-empty` / placeholder / control attributes onto the editor DOM root. */
  const syncViewDomAttributes = (view: EditorView): void => {
    syncDomAttributes(view.dom, {
      isEmpty: isDocVisuallyEmpty(view.state.doc),
      placeholder,
      ...controlAttrs,
    })
  }

  let editor: Editor | null = null
  let liveInstance: MarkdownWysiwygEditorInstance | null = null
  const activeNodeViewCleanups = new Set<() => void>()
  const activeCodeBlockControllers = new Set<CodeBlockNodeViewController>()
  const previewSlotsById = new Map<string, CodeBlockPreviewSlot>()

  const emitPreviewSlots = (): void => {
    if (destroyed) return
    options.onCodeBlockPreviewSlotsChange?.([...previewSlotsById.values()])
  }

  const upsertPreviewSlot = (slot: CodeBlockPreviewSlot): void => {
    const existing = previewSlotsById.get(slot.id)
    if (
      existing !== undefined &&
      existing.container === slot.container &&
      existing.language === slot.language &&
      existing.code === slot.code
    ) {
      return
    }
    previewSlotsById.set(slot.id, slot)
    emitPreviewSlots()
  }

  const removePreviewSlot = (slotId: string): void => {
    if (previewSlotsById.delete(slotId)) {
      emitPreviewSlots()
    }
  }

  const registerNodeViewCleanup = (cleanup: () => void): (() => void) => {
    activeNodeViewCleanups.add(cleanup)
    return () => {
      activeNodeViewCleanups.delete(cleanup)
    }
  }
  const registerCodeBlockController = (ctrl: CodeBlockNodeViewController): (() => void) => {
    activeCodeBlockControllers.add(ctrl)
    return () => {
      activeCodeBlockControllers.delete(ctrl)
    }
  }
  const syncCodeBlockControllers = (): void => {
    for (const ctrl of activeCodeBlockControllers) {
      ctrl.syncState()
    }
  }
  const flushNodeViewCleanups = (): void => {
    const codeCtrls = [...activeCodeBlockControllers]
    activeCodeBlockControllers.clear()
    for (const ctrl of codeCtrls) {
      try {
        ctrl.destroy()
      } catch {
        // Ignore teardown errors.
      }
    }
    const fns = [...activeNodeViewCleanups]
    activeNodeViewCleanups.clear()
    for (const fn of fns) {
      try {
        fn()
      } catch {
        // Ignore teardown errors.
      }
    }
    if (previewSlotsById.size > 0) {
      previewSlotsById.clear()
      options.onCodeBlockPreviewSlotsChange?.([])
    }
  }

  const mountEl = options.container.ownerDocument.createElement('div')
  mountEl.className = 'helmx-md-mount'
  options.container.appendChild(mountEl)

  const cleanupMountedEditor = (): void => {
    if (cleanedUp) return
    cleanedUp = true
    destroyed = true
    liveInstance = null
    options.signal?.removeEventListener('abort', onAbort)
    flushNodeViewCleanups()
    mountEl.remove()
    const target = editor
    editor = null
    if (target !== null) {
      void target
        .destroy(true)
        .catch(() => {
          // Ignore teardown errors during unmount.
        })
        .finally(() => {
          mountEl.remove()
        })
    }
  }

  function onAbort(): void {
    destroyed = true
    if (hydrated) {
      cleanupMountedEditor()
    }
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const serializeDoc = (doc: ProseNode): string => {
    if (editor === null) return lastSerialized
    if (isDocVisuallyEmpty(doc) && !preserveTrailingNewline) {
      lastSerialized = ''
      return ''
    }
    const raw = editor.action((ctx) => ctx.get(serializerCtx)(doc))
    const processed = postProcessSerializedMarkdown(raw, {
      promptSafe,
      hardBreakStyle,
      preserveTrailingNewline,
    })
    lastSerialized = processed
    return processed
  }

  const createDocDecorationPlugin = (
    key: PluginKey<DecorationSet>,
    build: (doc: ProseNode) => DecorationSet,
    rebuildOnMeta = false,
  ) =>
    $prose(
      () =>
        new Plugin<DecorationSet>({
          key,
          state: {
            init: (_config, state) => build(state.doc),
            apply: (tr, oldSet, _oldState, newState) =>
              tr.docChanged || (rebuildOnMeta && tr.getMeta(key) !== undefined)
                ? build(newState.doc)
                : oldSet,
          },
          props: {
            decorations: (state) => key.getState(state) ?? DecorationSet.empty,
          },
        }),
    )

  const slotDecorationPlugin = createDocDecorationPlugin(
    SLOT_DECORATION_PLUGIN_KEY,
    (doc) => buildTemplateSlotDecorations(doc, highlightSlots),
    true,
  )
  const codeHighlightPlugin = createDocDecorationPlugin(
    CODE_HIGHLIGHT_PLUGIN_KEY,
    buildCodeBlockHighlightDecorations,
  )
  const alertDecorationPlugin = createDocDecorationPlugin(
    ALERT_DECORATION_PLUGIN_KEY,
    buildGitHubAlertDecorations,
  )

  let plainPasteRequestedUntil = 0
  let lastEmittedFindState: MarkdownFindMatchState = EMPTY_FIND_MATCH_STATE
  const emitFindMatchState = (next: MarkdownFindMatchState): void => {
    if (next.count === lastEmittedFindState.count && next.activeIndex === lastEmittedFindState.activeIndex) {
      return
    }
    lastEmittedFindState = next
    options.onFindMatchChange?.(next)
  }

  const scrollActiveFindMatchIntoView = (view: EditorView): void => {
    const activeEl = view.dom.querySelector<HTMLElement>('.helmx-md-find-match--active')
    if (activeEl !== null && typeof activeEl.scrollIntoView === 'function') {
      try {
        activeEl.scrollIntoView({ block: 'nearest' })
      } catch {
        // Ignore scroll errors in non-layout DOM environments.
      }
    }
  }

  const findDecorationPlugin = $prose(
    () =>
      new Plugin<FindPluginState>({
        key: FIND_DECORATION_PLUGIN_KEY,
        state: {
          init: () => EMPTY_FIND_STATE,
          apply: (tr, prev, _oldState, newState) => {
            const meta = tr.getMeta(FIND_DECORATION_PLUGIN_KEY) as FindPluginMeta | undefined
            if (meta !== undefined) {
              if (meta.type === 'clear') return EMPTY_FIND_STATE
              if (meta.type === 'set-query') {
                if (meta.query === '') return EMPTY_FIND_STATE
                const matches = findMatchesInProseDoc(newState.doc, meta.query, meta.matchCase)
                const activeIndex = findClosestMatchIndex(matches, meta.anchorPos, 1)
                return {
                  query: meta.query,
                  matchCase: meta.matchCase,
                  matches,
                  activeIndex,
                  decorations: buildFindDecorations(newState.doc, matches, activeIndex),
                }
              }
              if (meta.type === 'set-active') {
                if (prev.matches.length === 0) return prev
                const activeIndex =
                  ((meta.activeIndex % prev.matches.length) + prev.matches.length) % prev.matches.length
                if (activeIndex === prev.activeIndex && !tr.docChanged) return prev
                return {
                  ...prev,
                  activeIndex,
                  decorations: buildFindDecorations(newState.doc, prev.matches, activeIndex),
                }
              }
              if (meta.type === 'after-replace') {
                if (prev.query === '') return EMPTY_FIND_STATE
                const matches = findMatchesInProseDoc(newState.doc, prev.query, prev.matchCase)
                const activeIndex = findClosestMatchIndex(matches, meta.anchorPos, 1)
                return {
                  ...prev,
                  matches,
                  activeIndex,
                  decorations: buildFindDecorations(newState.doc, matches, activeIndex),
                }
              }
            }
            if (tr.docChanged && prev.query !== '') {
              const matches = findMatchesInProseDoc(newState.doc, prev.query, prev.matchCase)
              const activeIndex =
                matches.length === 0
                  ? -1
                  : prev.activeIndex >= 0 && prev.activeIndex < matches.length
                    ? prev.activeIndex
                    : findClosestMatchIndex(matches, newState.selection.from, 1)
              return {
                ...prev,
                matches,
                activeIndex,
                decorations: buildFindDecorations(newState.doc, matches, activeIndex),
              }
            }
            return prev
          },
        },
        props: {
          decorations: (state) =>
            FIND_DECORATION_PLUGIN_KEY.getState(state)?.decorations ?? DecorationSet.empty,
        },
      }),
  )

  const exitCodeBlockInView = (view: EditorView): boolean => {
    if (!editable) return false
    const { state } = view
    const codeDepth = findEnclosingNodeDepth(state, 'code_block')
    if (codeDepth === -1) return false
    const paragraphType = state.schema.nodes.paragraph
    if (paragraphType === undefined) return false
    const afterPos = state.selection.$from.after(codeDepth)
    let tr = state.tr.insert(afterPos, paragraphType.create())
    tr = tr.setSelection(TextSelection.create(tr.doc, afterPos + 1))
    view.dispatch(tr.scrollIntoView())
    return true
  }

  const toggleTaskItemCheckedInView = (view: EditorView): boolean => {
    if (!editable) return false
    const { state } = view
    const { $from } = state.selection
    for (let depth = $from.depth; depth >= 1; depth -= 1) {
      const node = $from.node(depth)
      if (node.type.name === 'list_item' && node.attrs.checked !== null && node.attrs.checked !== undefined) {
        const itemPos = $from.before(depth)
        view.dispatch(state.tr.setNodeAttribute(itemPos, 'checked', !node.attrs.checked))
        return true
      }
    }
    return false
  }

  const interactionPlugin = $prose(
    () =>
      new Plugin({
        key: INTERACTION_PLUGIN_KEY,
        view: (initialView) => {
          syncViewDomAttributes(initialView)
          return {
            update(view, prevState) {
              if (destroyed) return
              const docChanged = !prevState.doc.eq(view.state.doc)
              const selectionChanged = !prevState.selection.eq(view.state.selection)
              if (docChanged) {
                syncViewDomAttributes(view)
              }
              if (docChanged || selectionChanged) {
                for (const ctrl of activeCodeBlockControllers) {
                  ctrl.syncSelection(view.state)
                }
                options.onSelectionChange?.(computeActiveState(view.state))
                options.onCursorContextChange?.(computeCursorContext(view.state))
              }
              emitFindMatchState(toPublicFindState(FIND_DECORATION_PLUGIN_KEY.getState(view.state)))
              if (!hydrated || suppressUserChange || !docChanged) return
              const nextMarkdown = serializeDoc(view.state.doc)
              options.onUserMarkdownChange(nextMarkdown)
            },
          }
        },
        props: {
          nodeViews: {
            code_block: (node, view, getPos) =>
              createCodeBlockNodeView({
                initialNode: node,
                view,
                getPos,
                ownerDocument: options.container.ownerDocument,
                isEditable: () => editable,
                getLabels: () => codeBlockLabels,
                hasPreview: (lang) => options.hasCodeBlockPreview?.(lang) === true,
                upsertPreviewSlot,
                removePreviewSlot,
                onRequestLanguagePicker: options.onRequestCodeLanguagePicker,
                onRegisterController: registerCodeBlockController,
              }),
            table: (node: ProseNode) =>
              createTableNodeView(node, options.container.ownerDocument),
            ...(options.resolveImageSrc !== undefined
              ? {
                  image: (node: ProseNode) =>
                    createResolvedImageNodeView(
                      node,
                      options.container.ownerDocument,
                      options.resolveImageSrc!,
                      registerNodeViewCleanup,
                    ),
                }
              : {}),
          },
          handleKeyDown: (view, event) => {
            if (destroyed) return false
            if (event.isComposing) return false
            const hasModifier = event.ctrlKey || event.metaKey || event.altKey
            if (event.keyCode === 229 && !hasModifier) return false

            if (options.onKeyDown !== undefined) {
              const ctx = computeCursorContext(view.state)
              const handled = options.onKeyDown(event, ctx)
              if (handled === true || event.defaultPrevented) {
                return true
              }
            }

            const keyLower = resolveEditorShortcutKeyLower(event)
            if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && keyLower === 's') {
              if (options.onSave !== undefined) {
                event.preventDefault()
                event.stopPropagation()
                options.onSave()
                return true
              }
            }

            if (options.onRequestFind !== undefined) {
              if (isFindShortcut(event)) {
                const handled = options.onRequestFind({ replace: false })
                if (handled !== false) {
                  event.preventDefault()
                  event.stopPropagation()
                  return true
                }
              } else if (isReplaceShortcut(event)) {
                const handled = options.onRequestFind({ replace: true })
                if (handled !== false) {
                  event.preventDefault()
                  event.stopPropagation()
                  return true
                }
              }
            }

            if (editable && isPlainPasteShortcut(event)) {
              // Browser `ClipboardEvent('paste')` strips modifier flags; record a brief
              // intent window so the immediately following paste bypasses Markdown parsing.
              plainPasteRequestedUntil = Date.now() + 200
            }

            if (
              editable &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.shiftKey &&
              event.key === 'Tab' &&
              isInTable(view.state) &&
              liveInstance !== null
            ) {
              try {
                const rect = selectedRect(view.state)
                if (rect.bottom === rect.map.height && rect.right === rect.map.width) {
                  if (liveInstance.addTableRowAfter()) {
                    event.preventDefault()
                    event.stopPropagation()
                    return true
                  }
                }
              } catch {
                // Ignore malformed selection rects.
              }
            }

            if (editable && isStrictModModifier(event)) {
              const inCodeBlock = findEnclosingNodeDepth(view.state, 'code_block') !== -1
              if (inCodeBlock) {
                if (event.shiftKey && !event.altKey && event.key === 'Enter') {
                  if (exitCodeBlockInView(view)) {
                    event.preventDefault()
                    event.stopPropagation()
                    return true
                  }
                }
              } else {
                if (event.shiftKey && !event.altKey && keyLower === 'k' && options.onRequestLinkPopover !== undefined) {
                  const handled = options.onRequestLinkPopover()
                  if (handled !== false) {
                    event.preventDefault()
                    event.stopPropagation()
                    return true
                  }
                }

                if (event.shiftKey && !event.altKey && event.key === 'Enter') {
                  if (toggleTaskItemCheckedInView(view)) {
                    event.preventDefault()
                    event.stopPropagation()
                    return true
                  }
                }
              }
            }

            if (
              hardBreakStyle === 'newline' &&
              event.key === 'Enter' &&
              event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey
            ) {
              event.preventDefault()
              const inCode = findEnclosingNodeDepth(view.state, 'code_block') !== -1
              if (inCode) {
                view.dispatch(view.state.tr.insertText('\n').scrollIntoView())
              } else {
                const hbType = view.state.schema.nodes.hardbreak
                if (hbType !== undefined) {
                  const tr = view.state.tr.replaceSelectionWith(hbType.create({ isInline: true }), true)
                  view.dispatch(tr.scrollIntoView())
                }
              }
              return true
            }

            return false
          },
          handlePaste:
            hardBreakStyle === 'newline'
              ? (view, event) => {
                  if (destroyed || !editable) return false
                  const dt = event.clipboardData
                  if (!dt || hasImageClipboardPayload(dt)) return false
                  const plain = dt.getData('text/plain')
                  if (plain === '') return false
                  const html = dt.getData('text/html')
                  if (plain.includes('\n') || plain.includes('\r') || html !== '') {
                    event.preventDefault()
                    const { from, to } = view.state.selection
                    replaceRangeWithPlainFragment(view, from, to, plain, 'newline')
                    return true
                  }
                  return false
                }
              : (view, event) => {
                  if (destroyed || !editable || editor === null) return false
                  const dt = event.clipboardData
                  if (!dt || hasImageClipboardPayload(dt)) return false
                  const plain = dt.getData('text/plain')
                  if (plain === '') return false
                  // Inside a code block, always keep literal plain text paste.
                  if (findEnclosingNodeDepth(view.state, 'code_block') !== -1) {
                    plainPasteRequestedUntil = 0
                    return false
                  }
                  const wantsPlainPaste =
                    plainPasteRequestedUntil > 0 && Date.now() <= plainPasteRequestedUntil
                  plainPasteRequestedUntil = 0
                  if (wantsPlainPaste) {
                    event.preventDefault()
                    const { from, to } = view.state.selection
                    replaceRangeWithPlainFragment(view, from, to, plain, hardBreakStyle)
                    return true
                  }
                  const html = dt.getData('text/html')
                  if (hasSemanticRichHtml(html)) return false

                  // Pasting a single http(s) URL onto selected text wraps it as a link.
                  const trimmedUrl = plain.trim()
                  if (!view.state.selection.empty && isSingleHttpUrl(trimmedUrl)) {
                    const linkType = view.state.schema.marks.link
                    if (linkType !== undefined) {
                      event.preventDefault()
                      const { from, to } = view.state.selection
                      const mark = linkType.create({ href: trimmedUrl })
                      view.dispatch(
                        view.state.tr.removeMark(from, to, linkType).addMark(from, to, mark).scrollIntoView(),
                      )
                      return true
                    }
                  }

                  if (!looksLikeMarkdownText(plain)) return false

                  let parsedDoc: ProseNode | null = null
                  try {
                    editor.action((ctx) => {
                      parsedDoc = parseNextDoc(ctx.get(parserCtx), plain.replace(/\r\n?/g, '\n'))
                    })
                  } catch {
                    return false
                  }
                  const docNode = parsedDoc as ProseNode | null
                  if (docNode === null || docNode.childCount === 0 || isDocVisuallyEmpty(docNode)) {
                    return false
                  }

                  event.preventDefault()
                  const firstIsPara = docNode.firstChild?.type.name === 'paragraph'
                  const lastIsPara = docNode.lastChild?.type.name === 'paragraph'
                  const slice =
                    docNode.childCount === 1 && firstIsPara
                      ? new Slice(docNode.content, 1, 1)
                      : new Slice(docNode.content, firstIsPara ? 1 : 0, lastIsPara ? 1 : 0)
                  view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
                  return true
                },
          handleDOMEvents: {
            click: (view, event) => {
              if (destroyed) return false
              const target = event.target
              if (!(target instanceof Element)) return false

              const anchor = target.closest('a[href]')
              if (anchor instanceof HTMLAnchorElement) {
                const href = anchor.getAttribute('href')
                if (href !== null && href !== '') {
                  event.preventDefault()
                  if (event.metaKey || event.ctrlKey) {
                    options.onLinkClick?.(href, event)
                    return true
                  }
                  return false
                }
              }

              if (editable) {
                const taskLi = target.closest('li[data-item-type="task"]')
                if (taskLi instanceof HTMLElement) {
                  const rect = taskLi.getBoundingClientRect()
                  const inCheckboxGutter =
                    event.clientX >= rect.left - 4 &&
                    event.clientX <= rect.left + 26 &&
                    event.clientY >= rect.top &&
                    event.clientY <= rect.top + 30
                  if (inCheckboxGutter) {
                    const domPos = view.posAtDOM(taskLi, 0)
                    const $pos = view.state.doc.resolve(domPos)
                    for (let depth = $pos.depth; depth >= 1; depth -= 1) {
                      const node = $pos.node(depth)
                      if (node.type.name === 'list_item' && node.attrs.checked !== null) {
                        const nodePos = $pos.before(depth)
                        event.preventDefault()
                        view.dispatch(
                          view.state.tr.setNodeAttribute(nodePos, 'checked', !node.attrs.checked),
                        )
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
      }),
  )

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
          const extra: Item[] = [
            ...(promptSafe
              ? [{ plugin: remarkDisableRawHtml as unknown as Item['plugin'], options: {} }]
              : []),
            { plugin: remarkSlotRestorePlugin as unknown as Item['plugin'], options: {} },
          ]
          return [...prev, ...extra]
        })
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          editable: () => editable,
          attributes: {
            class: 'helmx-md-prosemirror',
            spellcheck: 'false',
          },
        }))
      })
      .use(promptSafe ? commonmarkWithoutEmptyLineBr : commonmark)
      .use(gfm)
      .use(cleanEmptyListItemSchema)
      .use(history)
      .config((ctx) => {
        if (hardBreakStyle === 'newline') {
          ctx.update(hardbreakSchema.key, (prev) => (innerCtx) => {
            const base = prev(innerCtx)
            return {
              ...base,
              toDOM: (node) => ['br', innerCtx.get(hardbreakAttr.key)(node)],
              toMarkdown: {
                match: (node) => node.type.name === 'hardbreak',
                runner: (state) => {
                  state.addNode('text', undefined, '\n')
                },
              },
            }
          })
        }
      })
      .use(slotDecorationPlugin)
      .use(codeHighlightPlugin)
      .use(alertDecorationPlugin)
      .use(findDecorationPlugin)
      .use(interactionPlugin)

    editor = candidate
    await candidate.create()
    activeSlotRestoreMap = new Map()

    if (destroyed || options.signal?.aborted) {
      destroyed = true
      cleanedUp = true
      options.signal?.removeEventListener('abort', onAbort)
      flushNodeViewCleanups()
      mountEl.remove()
      await candidate.destroy(true)
      mountEl.remove()
      return createNoopDestroyedInstance(options.initialMarkdown)
    }

    // ProseMirror initializes selection via `Selection.atStart(doc)`, which selects a leading atom
    // node (e.g. `---` horizontal rule or image) as a NodeSelection even before focus; normalize
    // to the first textblock cursor before hydration without polluting undo history.
    candidate.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      if (!(view.state.selection instanceof TextSelection)) {
        const preferred = resolvePreferredTextSelection(view.state.doc, 'start')
        if (!preferred.eq(view.state.selection)) {
          view.dispatch(view.state.tr.setSelection(preferred).setMeta('addToHistory', false))
        }
      }
    })

    hydrated = true

    const withView = (fn: (view: EditorView) => void): void => {
      if (destroyed || editor === null) return
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        fn(view)
      })
    }

    const emitSelectionAndCursor = (): void => {
      withView((view) => {
        options.onSelectionChange?.(computeActiveState(view.state))
        options.onCursorContextChange?.(computeCursorContext(view.state))
      })
    }

    const runEditorAction = (
      fn: (view: EditorView, ctx: Parameters<Parameters<Editor['action']>[0]>[0]) => void,
      focusFirst = true,
    ): void => {
      if (destroyed || editor === null) return
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        if (focusFirst) view.focus()
        fn(view, ctx)
      })
      emitSelectionAndCursor()
    }

    const runMilkdownCommand = <T,>(key: CmdKey<T>, payload?: T): void => {
      runEditorAction((_view, ctx) => {
        ctx.get(commandsCtx).call(key, payload)
      })
    }

    const setTaskCheckedInCurrentList = (view: EditorView, checked: boolean | null): void => {
      const { state } = view
      const listItemDepth = findEnclosingNodeDepth(state, 'list_item')
      if (listItemDepth === -1) return
      const itemPos = state.selection.$from.before(listItemDepth)
      view.dispatch(state.tr.setNodeAttribute(itemPos, 'checked', checked))
    }

    const toggleListOrQuote = (kind: ListWrapKind): void => {
      const wrapCmdKey = LIST_WRAP_COMMAND_SPEC[kind].wrapCmd.key
      runEditorAction((view, ctx) => {
        if (kind === 'blockquote') {
          if (findEnclosingNodeDepth(view.state, 'blockquote') !== -1) {
            lift(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(wrapCmdKey)
          }
          return
        }
        const current = computeActiveState(view.state)
        const listItemType = listItemSchema.type(ctx)
        if (kind === 'bulletList') {
          if (current.bulletList) {
            liftListItem(listItemType)(view.state, view.dispatch)
          } else if (current.taskList) {
            setTaskCheckedInCurrentList(view, null)
          } else if (current.orderedList) {
            const ordDepth = findEnclosingNodeDepth(view.state, 'ordered_list')
            if (ordDepth !== -1) {
              const pos = view.state.selection.$from.before(ordDepth)
              view.dispatch(view.state.tr.setNodeMarkup(pos, bulletListSchema.type(ctx)))
            }
          } else {
            ctx.get(commandsCtx).call(wrapCmdKey)
          }
          return
        }
        if (kind === 'orderedList') {
          if (current.orderedList) {
            liftListItem(listItemType)(view.state, view.dispatch)
          } else if (current.bulletList || current.taskList) {
            const bulletDepth = findEnclosingNodeDepth(view.state, 'bullet_list')
            if (bulletDepth !== -1) {
              const pos = view.state.selection.$from.before(bulletDepth)
              let tr = view.state.tr.setNodeMarkup(pos, orderedListSchema.type(ctx))
              const listNode = tr.doc.nodeAt(pos)
              listNode?.forEach((child, offset) => {
                if (child.type.name === 'list_item' && child.attrs.checked !== null) {
                  tr = tr.setNodeAttribute(pos + 1 + offset, 'checked', null)
                }
              })
              view.dispatch(tr)
            }
          } else {
            ctx.get(commandsCtx).call(wrapCmdKey)
          }
          return
        }
        if (current.taskList) {
          if (!liftListItem(listItemType)(view.state, view.dispatch)) {
            setTaskCheckedInCurrentList(view, null)
          }
          return
        }
        if (current.orderedList) {
          const ordDepth = findEnclosingNodeDepth(view.state, 'ordered_list')
          if (ordDepth !== -1) {
            const pos = view.state.selection.$from.before(ordDepth)
            view.dispatch(view.state.tr.setNodeMarkup(pos, bulletListSchema.type(ctx)))
          }
          setTaskCheckedInCurrentList(view, false)
          return
        }
        if (current.bulletList) {
          setTaskCheckedInCurrentList(view, false)
          return
        }
        if (ctx.get(commandsCtx).call(wrapCmdKey)) {
          setTaskCheckedInCurrentList(view, false)
        }
      })
    }

    const instance: MarkdownWysiwygEditorInstance = {
      toggleHeading(level) {
        runEditorAction((view, ctx) => {
          if (computeActiveState(view.state).headingLevel === level) {
            setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(wrapInHeadingCommand.key, level)
          }
        })
      },
      toggleBold: () => runMilkdownCommand(MARK_COMMAND_SPEC.bold.cmd.key),
      toggleItalic: () => runMilkdownCommand(MARK_COMMAND_SPEC.italic.cmd.key),
      toggleStrike: () => runMilkdownCommand(MARK_COMMAND_SPEC.strike.cmd.key),
      toggleInlineCode: () => runMilkdownCommand(MARK_COMMAND_SPEC.inlineCode.cmd.key),
      insertCodeBlock(language = '') {
        runEditorAction((view, ctx) => {
          if (computeActiveState(view.state).codeBlock) {
            setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(createCodeBlockCommand.key, language)
          }
        })
      },
      insertCodeBlockWithLanguagePicker() {
        runEditorAction((view, ctx) => {
          const codeType = codeBlockSchema.type(ctx)
          if (findEnclosingNodeDepth(view.state, 'code_block') === -1) {
            ctx.get(commandsCtx).call(createCodeBlockCommand.key, '')
          }
          const depth = findEnclosingNodeDepth(view.state, 'code_block')
          if (depth === -1 || options.onRequestCodeLanguagePicker === undefined) return
          const pos = view.state.selection.$from.before(depth)
          const node = view.state.doc.nodeAt(pos)
          const dom = view.nodeDOM(pos)
          const anchorEl =
            dom instanceof HTMLElement
              ? (dom.querySelector<HTMLElement>('.helmx-md-codeblock-lang-btn') ?? dom)
              : null
          if (anchorEl !== null && node !== null && node.type === codeType) {
            options.onRequestCodeLanguagePicker({
              anchorEl,
              pos,
              language: typeof node.attrs.language === 'string' ? node.attrs.language : '',
            })
          }
        })
      },
      exitCodeBlock() {
        let exited = false
        runEditorAction((view) => {
          exited = exitCodeBlockInView(view)
        })
        return exited
      },
      setCodeBlockLanguage(pos, language) {
        const normalizedLang = language.trim()
        runEditorAction((view) => {
          const { state } = view
          let targetPos: number | null = null

          if (pos !== undefined && pos >= 0 && pos < state.doc.content.size) {
            const candidate = state.doc.nodeAt(pos)
            if (candidate !== null && candidate.type.name === 'code_block') {
              targetPos = pos
            }
          }

          if (targetPos === null) {
            const depth = findEnclosingNodeDepth(state, 'code_block')
            if (depth !== -1) {
              targetPos = state.selection.$from.before(depth)
            }
          }

          if (targetPos === null) return
          const targetNode = state.doc.nodeAt(targetPos)
          if (targetNode === null || targetNode.type.name !== 'code_block') return

          let tr = state.tr.setNodeMarkup(targetPos, undefined, {
            ...targetNode.attrs,
            language: normalizedLang,
          })

          // Place caret inside the code block if current selection lies outside it.
          const contentStart = targetPos + 1
          const contentEnd = targetPos + targetNode.nodeSize - 1
          if (state.selection.from < contentStart || state.selection.to > contentEnd) {
            tr = tr.setSelection(TextSelection.create(tr.doc, contentEnd))
          }

          view.dispatch(tr)
          view.focus()
        }, false)
      },
      toggleBulletList: () => toggleListOrQuote('bulletList'),
      toggleOrderedList: () => toggleListOrQuote('orderedList'),
      toggleTaskList: () => toggleListOrQuote('taskList'),
      toggleTaskItemChecked() {
        let toggled = false
        runEditorAction((view) => {
          toggled = toggleTaskItemCheckedInView(view)
        })
        return toggled
      },
      toggleBlockquote: () => toggleListOrQuote('blockquote'),
      insertAlert(kind) {
        runEditorAction((view, ctx) => {
          const { state } = view
          const bqType = blockquoteSchema.type(ctx)
          const paraType = paragraphSchema.type(ctx)
          const tagParagraph = paraType.create(null, [state.schema.text(`[!${kind.toUpperCase()}]`)])
          const bodyParagraph = paraType.create()
          const alertNode = bqType.create(null, [tagParagraph, bodyParagraph])
          const { $from } = state.selection
          let tr = state.tr
          let insertPos: number
          if (
            state.selection.empty &&
            $from.depth === 1 &&
            $from.parent.type.name === 'paragraph' &&
            $from.parent.content.size === 0
          ) {
            const start = $from.before(1)
            const end = $from.after(1)
            tr = tr.replaceWith(start, end, alertNode)
            insertPos = start
          } else {
            const from = state.selection.from
            tr = tr.replaceSelectionWith(alertNode, false)
            insertPos = Math.min(from, tr.doc.content.size)
          }
          const bodyCaretPos = Math.min(insertPos + 1 + tagParagraph.nodeSize + 1, tr.doc.content.size)
          const resolved = tr.doc.resolve(bodyCaretPos)
          const sel = resolved.parent.isTextblock
            ? TextSelection.create(tr.doc, bodyCaretPos)
            : (Selection.findFrom(resolved, -1, true) ?? Selection.near(resolved, 1))
          view.dispatch(tr.setSelection(sel).scrollIntoView())
        })
      },
      insertHr: () => runMilkdownCommand(insertHrCommand.key),
      setLink(href, linkOptions?: MarkdownSetLinkOptions) {
        if (destroyed || editor === null) return
        const trimmed = href.trim()
        const customText = linkOptions?.text?.trim() ?? ''
        const replaceText = linkOptions?.replaceText === true && customText !== ''
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const linkType = linkSchema.type(ctx)
          const { state } = view
          const { from, to, empty } = state.selection

          if (trimmed === '') {
            if (!empty) {
              view.dispatch(state.tr.removeMark(from, to, linkType))
            } else {
              const range = findMarkRange(state, from, linkType)
              if (range !== null) {
                view.dispatch(state.tr.removeMark(range.from, range.to, linkType))
              }
            }
            return
          }

          const mark = linkType.create({ href: trimmed })
          if (!empty) {
            if (replaceText) {
              const textNode = state.schema.text(customText, [mark])
              let tr = state.tr.replaceWith(from, to, textNode)
              tr = tr.setSelection(TextSelection.create(tr.doc, from + customText.length))
              tr = tr.setStoredMarks([])
              view.dispatch(tr.scrollIntoView())
              return
            }
            // Preserve inline marks (bold/italic/code) inside the selection when display text is unchanged.
            view.dispatch(state.tr.removeMark(from, to, linkType).addMark(from, to, mark))
            return
          }

          const existingRange = findMarkRange(state, from, linkType)
          if (existingRange !== null) {
            if (replaceText) {
              const preservedMarks = state.doc
                .resolve(Math.min(existingRange.from + 1, existingRange.to))
                .marks()
                .filter((m) => m.type !== linkType)
              const textNode = state.schema.text(customText, [...preservedMarks, mark])
              let tr = state.tr.replaceWith(existingRange.from, existingRange.to, textNode)
              tr = tr.setSelection(TextSelection.create(tr.doc, existingRange.from + customText.length))
              tr = tr.setStoredMarks([])
              view.dispatch(tr.scrollIntoView())
              return
            }
            view.dispatch(
              state.tr
                .removeMark(existingRange.from, existingRange.to, linkType)
                .addMark(existingRange.from, existingRange.to, mark),
            )
            return
          }

          const label = customText || trimmed
          const textNode = state.schema.text(label, [mark])
          let tr = state.tr.replaceSelectionWith(textNode, false)
          tr = tr.setSelection(TextSelection.create(tr.doc, from + label.length))
          tr = tr.setStoredMarks([])
          view.dispatch(tr.scrollIntoView())
        })
        emitSelectionAndCursor()
      },
      getLinkContext(): MarkdownEditorLinkContext {
        if (destroyed || editor === null) return EMPTY_LINK_CONTEXT
        return editor.action((ctx) => {
          const { state } = ctx.get(editorViewCtx)
          const linkType = state.schema.marks.link
          const href = getActiveLinkHref(state, linkType)
          const { from, to, empty } = state.selection
          if (!empty) {
            return {
              href,
              text: state.doc.textBetween(from, to, ' ', ''),
              hasSelection: true,
            }
          }
          if (linkType !== undefined) {
            const existingRange = findMarkRange(state, from, linkType)
            if (existingRange !== null) {
              return {
                href,
                text: state.doc.textBetween(existingRange.from, existingRange.to, ' ', ''),
                hasSelection: false,
              }
            }
          }
          return { href, text: '', hasSelection: false }
        })
      },
      getSelectedText(): string {
        if (destroyed || editor === null) return ''
        return editor.action((ctx) => {
          const { state } = ctx.get(editorViewCtx)
          const { from, to, empty } = state.selection
          if (empty) return ''
          return state.doc.textBetween(from, to, '\n', '')
        })
      },
      setFindQuery(params: MarkdownFindQuery & { readonly reveal?: boolean }): MarkdownFindMatchState {
        if (destroyed || editor === null) return EMPTY_FIND_MATCH_STATE
        let result: MarkdownFindMatchState = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const tr = view.state.tr
            .setMeta(FIND_DECORATION_PLUGIN_KEY, {
              type: 'set-query',
              query: params.query,
              matchCase: params.matchCase,
              anchorPos: view.state.selection.from,
            } satisfies FindPluginMeta)
            .setMeta('addToHistory', false)
          view.dispatch(tr)
          const next = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          result = toPublicFindState(next)
          if (params.reveal !== false && next !== undefined && next.activeIndex >= 0) {
            const active = next.matches[next.activeIndex]
            if (active !== undefined) {
              const selTr = view.state.tr
                .setSelection(TextSelection.create(view.state.doc, active.from, active.to))
                .setMeta('addToHistory', false)
              view.dispatch(selTr)
              scrollActiveFindMatchIntoView(view)
            }
          }
        })
        return result
      },
      findNextMatch(): MarkdownFindMatchState {
        if (destroyed || editor === null) return EMPTY_FIND_MATCH_STATE
        let result: MarkdownFindMatchState = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          if (cur === undefined || cur.matches.length === 0) {
            result = EMPTY_FIND_MATCH_STATE
            return
          }
          const nextIdx = stepMatchIndex(cur.matches.length, cur.activeIndex, 1)
          const target = cur.matches[nextIdx]
          if (target === undefined) return
          const tr = view.state.tr
            .setMeta(FIND_DECORATION_PLUGIN_KEY, {
              type: 'set-active',
              activeIndex: nextIdx,
            } satisfies FindPluginMeta)
            .setSelection(TextSelection.create(view.state.doc, target.from, target.to))
            .setMeta('addToHistory', false)
          view.dispatch(tr)
          scrollActiveFindMatchIntoView(view)
          result = toPublicFindState(FIND_DECORATION_PLUGIN_KEY.getState(view.state))
        })
        return result
      },
      findPrevMatch(): MarkdownFindMatchState {
        if (destroyed || editor === null) return EMPTY_FIND_MATCH_STATE
        let result: MarkdownFindMatchState = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          if (cur === undefined || cur.matches.length === 0) {
            result = EMPTY_FIND_MATCH_STATE
            return
          }
          const prevIdx = stepMatchIndex(cur.matches.length, cur.activeIndex, -1)
          const target = cur.matches[prevIdx]
          if (target === undefined) return
          const tr = view.state.tr
            .setMeta(FIND_DECORATION_PLUGIN_KEY, {
              type: 'set-active',
              activeIndex: prevIdx,
            } satisfies FindPluginMeta)
            .setSelection(TextSelection.create(view.state.doc, target.from, target.to))
            .setMeta('addToHistory', false)
          view.dispatch(tr)
          scrollActiveFindMatchIntoView(view)
          result = toPublicFindState(FIND_DECORATION_PLUGIN_KEY.getState(view.state))
        })
        return result
      },
      replaceCurrentMatch(replacement: string): MarkdownFindMatchState {
        if (destroyed || editor === null || !editable) return EMPTY_FIND_MATCH_STATE
        let result: MarkdownFindMatchState = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          if (cur === undefined || cur.matches.length === 0 || cur.activeIndex < 0) {
            result = toPublicFindState(cur)
            return
          }
          const target = cur.matches[cur.activeIndex]
          if (target === undefined) return
          const anchorAfter = target.from + replacement.length
          let tr =
            replacement === ''
              ? view.state.tr.delete(target.from, target.to)
              : view.state.tr.insertText(replacement, target.from, target.to)
          tr = tr.setMeta(FIND_DECORATION_PLUGIN_KEY, {
            type: 'after-replace',
            anchorPos: anchorAfter,
          } satisfies FindPluginMeta)
          view.dispatch(tr)

          const next = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          result = toPublicFindState(next)
          if (next !== undefined && next.activeIndex >= 0) {
            const nextMatch = next.matches[next.activeIndex]
            if (nextMatch !== undefined) {
              const selTr = view.state.tr
                .setSelection(TextSelection.create(view.state.doc, nextMatch.from, nextMatch.to))
                .setMeta('addToHistory', false)
              view.dispatch(selTr)
              scrollActiveFindMatchIntoView(view)
            }
          }
        })
        return result
      },
      replaceAllMatches(replacement: string): { readonly replaced: number; readonly state: MarkdownFindMatchState } {
        if (destroyed || editor === null || !editable) {
          return { replaced: 0, state: EMPTY_FIND_MATCH_STATE }
        }
        let replaced = 0
        let stateResult: MarkdownFindMatchState = EMPTY_FIND_MATCH_STATE
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          if (cur === undefined || cur.matches.length === 0) {
            stateResult = toPublicFindState(cur)
            return
          }
          let tr = view.state.tr
          for (let i = cur.matches.length - 1; i >= 0; i -= 1) {
            const m = cur.matches[i]!
            tr =
              replacement === ''
                ? tr.delete(m.from, m.to)
                : tr.insertText(replacement, m.from, m.to)
          }
          replaced = cur.matches.length
          tr = tr.setMeta(FIND_DECORATION_PLUGIN_KEY, {
            type: 'after-replace',
            anchorPos: 0,
          } satisfies FindPluginMeta)
          view.dispatch(tr)
          stateResult = toPublicFindState(FIND_DECORATION_PLUGIN_KEY.getState(view.state))
        })
        return { replaced, state: stateResult }
      },
      clearFind(): void {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const cur = FIND_DECORATION_PLUGIN_KEY.getState(view.state)
          if (cur === undefined || cur.query === '') return
          view.dispatch(
            view.state.tr
              .setMeta(FIND_DECORATION_PLUGIN_KEY, { type: 'clear' } satisfies FindPluginMeta)
              .setMeta('addToHistory', false),
          )
        })
      },
      insertImage(attrs) {
        if (destroyed || editor === null) return
        const src = attrs.src.trim()
        if (src === '') return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const imgType = imageSchema.type(ctx)
          const imgNode = imgType.create({
            src,
            alt: attrs.alt ?? '',
            title: attrs.title ?? '',
          })
          const tr = view.state.tr.replaceSelectionWith(imgNode, false)
          view.dispatch(tr.scrollIntoView())
        })
        emitSelectionAndCursor()
      },
      insertLink(attrs) {
        if (destroyed || editor === null) return
        const href = attrs.href.trim()
        if (href === '') return
        const label = attrs.text.trim() || href
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const linkType = linkSchema.type(ctx)
          const { state } = view
          const from = state.selection.from
          const mark = linkType.create({ href })
          const textNode = state.schema.text(label, [mark])
          let tr = state.tr.replaceSelectionWith(textNode, false)
          tr = tr.setSelection(TextSelection.create(tr.doc, from + label.length))
          tr = tr.setStoredMarks([])
          view.dispatch(tr.scrollIntoView())
        })
        emitSelectionAndCursor()
      },
      insertTable(rows = 3, cols = 3) {
        runMilkdownCommand(insertTableCommand.key, { row: rows, col: cols })
      },
      addTableRowBefore() {
        let ok = false
        runEditorAction((view, ctx) => {
          if (!isInTable(view.state)) return
          const rect = selectedRect(view.state)
          // GFM tableSchema enforces `table_header_row table_row+`: never insert a data row above row 0.
          if (rect.top === 0) return
          let rowPos = rect.tableStart
          for (let i = 0; i < rect.top; i += 1) rowPos += rect.table.child(i).nodeSize
          let tr = addRowWithAlignment(ctx, view.state.tr, rect, rect.top)
          const nextSel = Selection.findFrom(tr.doc.resolve(rowPos), 1, true)
          if (nextSel !== null) tr = tr.setSelection(nextSel)
          view.dispatch(tr.scrollIntoView())
          ok = true
        })
        return ok
      },
      addTableRowAfter() {
        let ok = false
        runEditorAction((view, ctx) => {
          if (!isInTable(view.state)) return
          const rect = selectedRect(view.state)
          const targetRow = rect.bottom
          let rowPos = rect.tableStart
          for (let i = 0; i < targetRow; i += 1) rowPos += rect.table.child(i).nodeSize
          let tr = addRowWithAlignment(ctx, view.state.tr, rect, targetRow)
          const nextSel = Selection.findFrom(tr.doc.resolve(rowPos), 1, true)
          if (nextSel !== null) tr = tr.setSelection(nextSel)
          view.dispatch(tr.scrollIntoView())
          ok = true
        })
        return ok
      },
      deleteTableRow() {
        let ok = false
        runEditorAction((view) => {
          if (!isInTable(view.state)) return
          const rect = selectedRect(view.state)
          // Row 0 is the required `table_header_row`; never delete it in isolation.
          if (rect.top === 0) return
          // Deleting the sole data row would violate `table_header_row table_row+`; delete the whole table cleanly.
          if (rect.map.height <= 2) {
            ok = pmDeleteTable(view.state, view.dispatch)
            return
          }
          ok = deleteRow(view.state, view.dispatch)
        })
        return ok
      },
      addTableColBefore() {
        let ok = false
        runEditorAction((view) => {
          if (!isInTable(view.state)) return
          ok = addColumnBefore(view.state, view.dispatch)
        })
        return ok
      },
      addTableColAfter() {
        let ok = false
        runEditorAction((view) => {
          if (!isInTable(view.state)) return
          ok = addColumnAfter(view.state, view.dispatch)
        })
        return ok
      },
      deleteTableCol() {
        let ok = false
        runEditorAction((view) => {
          if (!isInTable(view.state)) return
          const rect = selectedRect(view.state)
          if (rect.map.width <= 1) {
            ok = pmDeleteTable(view.state, view.dispatch)
            return
          }
          ok = deleteColumn(view.state, view.dispatch)
        })
        return ok
      },
      setTableColumnAlignment(alignment) {
        let ok = false
        runEditorAction((view) => {
          if (!isInTable(view.state)) return
          const rect = selectedRect(view.state)
          let tr = view.state.tr
          const seen = new Set<number>()
          // Sync alignment across row 0 (`table_header`) AND all body rows so DOM and GFM serialization stay identical.
          for (let col = rect.left; col < rect.right; col += 1) {
            for (let row = 0; row < rect.map.height; row += 1) {
              const cellOffset = rect.map.map[row * rect.map.width + col]
              if (cellOffset === undefined || seen.has(cellOffset)) continue
              seen.add(cellOffset)
              const cellPos = rect.tableStart + cellOffset
              const cellNode = tr.doc.nodeAt(cellPos)
              if (cellNode !== null) {
                tr = tr.setNodeAttribute(cellPos, 'alignment', alignment)
              }
            }
          }
          if (tr.docChanged) {
            view.dispatch(tr)
            ok = true
          }
        })
        return ok
      },
      deleteTable() {
        let ok = false
        runEditorAction((view) => {
          if (!isInTable(view.state)) return
          ok = pmDeleteTable(view.state, view.dispatch)
        })
        return ok
      },
      undo() {
        runMilkdownCommand(undoCommand.key)
      },
      redo() {
        runMilkdownCommand(redoCommand.key)
      },
      setEditable(nextEditable) {
        editable = nextEditable
        withView((view) => {
          view.setProps({ editable: () => editable })
        })
        syncCodeBlockControllers()
      },
      setPlaceholder(nextPlaceholder) {
        placeholder = nextPlaceholder
        withView(syncViewDomAttributes)
      },
      setHighlightTemplateSlots(enabled) {
        if (highlightSlots === enabled) return
        highlightSlots = enabled
        withView((view) => {
          view.dispatch(view.state.tr.setMeta(SLOT_DECORATION_PLUGIN_KEY, enabled))
        })
      },
      setCodeBlockLabels(nextLabels) {
        codeBlockLabels = nextLabels
        syncCodeBlockControllers()
      },
      refreshCodeBlockPreviews() {
        syncCodeBlockControllers()
      },
      setControlAttributes(nextAttrs) {
        controlAttrs = { ...nextAttrs }
        withView(syncViewDomAttributes)
      },
      setMarkdown(nextMarkdown, setOptions?: MarkdownSetOptions) {
        if (destroyed || editor === null) return
        preserveTrailingNewline = nextMarkdown.endsWith('\n')
        lastSerialized = nextMarkdown
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const nextDoc = parseNextDoc(ctx.get(parserCtx), nextMarkdown)
          if (view.state.doc.eq(nextDoc)) {
            syncViewDomAttributes(view)
            return
          }
          suppressUserChange = true
          try {
            const prevFrom = view.state.selection.from
            let tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
            tr = tr.setMeta('addToHistory', false)
            tr = tr.setSelection(
              setOptions?.preserveSelection === true
                ? resolvePreservedTextSelection(tr.doc, prevFrom)
                : resolvePreferredTextSelection(tr.doc, 'end'),
            )
            view.dispatch(tr)
          } finally {
            suppressUserChange = false
          }
        })
        emitSelectionAndCursor()
      },
      applyMarkdownEdit(nextMarkdown) {
        if (destroyed || editor === null) return
        preserveTrailingNewline = nextMarkdown.endsWith('\n')
        let changedInView = false
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const nextDoc = parseNextDoc(ctx.get(parserCtx), nextMarkdown)
          if (view.state.doc.eq(nextDoc)) {
            syncViewDomAttributes(view)
            return
          }
          const prevFrom = view.state.selection.from
          let tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
          const clampedPos = Math.max(0, Math.min(prevFrom, tr.doc.content.size))
          tr = tr.setSelection(Selection.near(tr.doc.resolve(clampedPos)))
          view.dispatch(tr)
          changedInView = true
        })
        if (!changedInView && nextMarkdown !== lastSerialized) {
          lastSerialized = nextMarkdown
          if (hydrated) {
            options.onUserMarkdownChange(nextMarkdown)
          }
        }
        emitSelectionAndCursor()
      },
      getCursorContext() {
        if (destroyed || editor === null) return EMPTY_CURSOR_CONTEXT
        return editor.action((ctx) => computeCursorContext(ctx.get(editorViewCtx).state))
      },
      replaceBeforeCursor(deleteChars, insertFragment) {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { from, to } = view.state.selection
          const deleteFrom = resolveDeleteStartPos(view.state.doc, from, Math.max(0, deleteChars))
          replaceRangeWithPlainFragment(view, deleteFrom, to, insertFragment, hardBreakStyle)
          view.focus()
        })
        emitSelectionAndCursor()
      },
      insertText(fragment) {
        if (destroyed || editor === null || fragment === '') return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { from, to } = view.state.selection
          replaceRangeWithPlainFragment(view, from, to, fragment, hardBreakStyle)
          view.focus()
        })
        emitSelectionAndCursor()
      },
      replaceAllPlainText(nextText) {
        if (destroyed || editor === null) return
        const normalized = nextText.replace(/\r\n?/g, '\n')
        preserveTrailingNewline = normalized.endsWith('\n')
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { state } = view
          const paragraphType = state.schema.nodes.paragraph
          if (paragraphType === undefined) return
          const content =
            normalized === ''
              ? Fragment.from(paragraphType.create())
              : buildPlainTextSlice(state.schema, normalized, hardBreakStyle === 'newline').content
          let tr = state.tr.replaceWith(0, state.doc.content.size, content)
          tr = tr.setSelection(Selection.atEnd(tr.doc))
          view.dispatch(tr.scrollIntoView())
          view.focus()
        })
        emitSelectionAndCursor()
      },
      focus(pos) {
        withView((view) => {
          if (pos === 'start') {
            view.dispatch(
              view.state.tr
                .setSelection(resolvePreferredTextSelection(view.state.doc, 'start'))
                .setMeta('addToHistory', false),
            )
          } else if (pos === 'end') {
            view.dispatch(
              view.state.tr
                .setSelection(resolvePreferredTextSelection(view.state.doc, 'end'))
                .setMeta('addToHistory', false),
            )
          }
          for (const ctrl of activeCodeBlockControllers) {
            ctrl.syncSelection(view.state)
          }
          view.focus()
        })
      },
      focusAtPoint(point: MarkdownEditorFocusPoint, focusOptions?: MarkdownEditorFocusPointOptions) {
        if (destroyed || editor === null) return false
        let focused = false
        const isPreviewCodeBlock = (node: ProseNode): boolean => {
          const rawLang = typeof node.attrs.language === 'string' ? node.attrs.language : ''
          const normalizedLang = rawLang.trim().toLowerCase().split(/\s+/)[0] ?? ''
          return normalizedLang !== '' && options.hasCodeBlockPreview?.(normalizedLang) === true
        }
        withView((view) => {
          const domRect = view.dom.getBoundingClientRect()
          let left = point.clientX
          let top = point.clientY
          if (domRect.width > 0 && domRect.height > 0) {
            const insetX = Math.min(8, domRect.width / 2)
            const insetY = Math.min(4, domRect.height / 2)
            left = Math.max(domRect.left + insetX, Math.min(domRect.right - insetX, left))
            top = Math.max(domRect.top + insetY, Math.min(domRect.bottom - insetY, top))
          }
          const hit = view.posAtCoords({ left, top })
          if (hit === null) return
          const selection = resolvePointTextSelection(
            view.state.doc,
            hit.pos,
            focusOptions?.avoidCodeBlockPreview === true,
            isPreviewCodeBlock,
          )
          view.dispatch(view.state.tr.setSelection(selection).setMeta('addToHistory', false))
          for (const ctrl of activeCodeBlockControllers) {
            ctrl.syncSelection(view.state)
          }
          view.focus()
          focused = true
        })
        if (focused) emitSelectionAndCursor()
        return focused
      },
      getActiveState() {
        if (destroyed || editor === null) return EMPTY_ACTIVE_STATE
        return editor.action((ctx) => computeActiveState(ctx.get(editorViewCtx).state))
      },
      getMarkdown() {
        if (destroyed || editor === null) return lastSerialized
        return editor.action((ctx) => serializeDoc(ctx.get(editorViewCtx).state.doc))
      },
      destroy() {
        cleanupMountedEditor()
      },
    }

    liveInstance = instance
    emitSelectionAndCursor()
    return instance
  } catch (err) {
    cleanupMountedEditor()
    throw err
  }
}

const _assertRuntimeContract: MarkdownEditorRuntime = {
  createMarkdownWysiwygEditor,
}
void _assertRuntimeContract
