import { setBlockType, wrapIn } from '@milkdown/prose/commands'
import { closeHistory } from '@milkdown/prose/history'
import { Fragment, type ResolvedPos } from '@milkdown/prose/model'
import { liftListItem } from '@milkdown/prose/schema-list'
import { type EditorState, NodeSelection, Selection, TextSelection } from '@milkdown/prose/state'
import { isInTable, selectedRect } from '@milkdown/prose/tables'
import type { EditorView } from '@milkdown/prose/view'
import { isStrictModModifier } from './config.js'

export const LIST_NODE_NAMES = new Set(['bullet_list', 'ordered_list'])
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

export function wrapSelection(view: EditorView, from: number, to: number, text: string): boolean {
  const closer = WRAPPING_DELIMITERS.get(text)
  const { selection } = view.state
  if (!closer || from === to || !(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to)
    || from !== selection.from || to !== selection.to || selection.$from.parent.type.spec.code === true) return false
  const tr = view.state.tr.insertText(closer, to).insertText(text, from)
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, selection.anchor + text.length, selection.head + text.length)))
  return true
}

export function findEnclosingNodeDepth(state: EditorState, nodeName: string): number {
  const { $from } = state.selection
  for (let d = $from.depth; d >= 1; d -= 1) if ($from.node(d).type.name === nodeName) return d
  return -1
}

export function enclosingList($from: ResolvedPos) {
  for (let depth = $from.depth; depth > 1; depth--) {
    const item = $from.node(depth)
    const parent = $from.node(depth - 1)
    if (item.type.name === 'list_item' && LIST_NODE_NAMES.has(parent.type.name)) {
      return {
        itemPos: $from.before(depth), listPos: $from.before(depth - 1),
        ordered: parent.type.name === 'ordered_list', task: item.attrs.checked != null,
      }
    }
  }
  return null
}

export function toggleList(view: EditorView, target: 'bullet' | 'ordered' | 'task') {
  const { state, dispatch } = view
  const { bullet_list, ordered_list, list_item } = state.schema.nodes
  if (!bullet_list || !ordered_list || !list_item) return
  const list = enclosingList(state.selection.$from)
  const ordered = target === 'ordered', task = target === 'task'
  const type = ordered ? ordered_list : bullet_list
  if (!list) {
    // Mark the wrapped item before dispatch so observers and undo see one edit.
    wrapIn(type)(state, tr => {
      const wrapped = task && enclosingList(tr.selection.$from)
      if (wrapped) tr.setNodeAttribute(wrapped.itemPos, 'checked', false)
      dispatch(tr)
    })
    return
  }
  const active = ordered ? list.ordered : task ? list.task : !list.ordered && !list.task
  if (active) {
    if (!liftListItem(list_item)(state, dispatch) && task) dispatch(state.tr.setNodeAttribute(list.itemPos, 'checked', null))
    return
  }
  if (task || (!ordered && list.task)) {
    // A checkbox belongs to the current item, including inside a numbered list.
    dispatch(state.tr.setNodeAttribute(list.itemPos, 'checked', task ? false : null))
    return
  }

  const tr = state.tr.setNodeMarkup(list.listPos, type)
  // Milkdown infers the list type from the first item. Update direct siblings together,
  // leaving nested lists and their checkboxes intact.
  tr.doc.nodeAt(list.listPos)?.forEach((child, offset) => {
    if (child.type !== list_item) return
    const pos = list.listPos + 1 + offset
    if (!ordered) tr.setNodeMarkup(pos, undefined, { ...child.attrs, listType: 'bullet', label: list_item.spec.attrs?.label?.default })
    else if (child.attrs.checked != null) tr.setNodeAttribute(pos, 'checked', null)
  })
  dispatch(tr)
}

export function toggleTaskItem(view: EditorView, $from = view.state.selection.$from): boolean {
  for (let d = $from.depth; d >= 1; d -= 1) {
    const node = $from.node(d)
    if (node.type.name === 'list_item' && node.attrs.checked != null) {
      view.dispatch(view.state.tr.setNodeAttribute($from.before(d), 'checked', !node.attrs.checked))
      return true
    }
  }
  return false
}

export function insertParagraphBesideCode(view: EditorView, codeDepth: number, side: 'before' | 'after', stripTrailingChars = 0): boolean {
  const paraType = view.state.schema.nodes.paragraph
  if (codeDepth === -1 || !paraType) return false
  const { $from } = view.state.selection
  const parent = $from.node(codeDepth - 1)
  const insertIndex = side === 'before' ? $from.index(codeDepth - 1) : $from.indexAfter(codeDepth - 1)
  if (!parent.canReplaceWith(insertIndex, insertIndex, paraType)) return false
  let tr = view.state.tr
  if (stripTrailingChars > 0) {
    const endPos = $from.end(codeDepth)
    tr = tr.delete(Math.max($from.start(codeDepth), endPos - stripTrailingChars), endPos)
  }
  const pos = side === 'before' ? $from.before(codeDepth) : tr.mapping.map($from.after(codeDepth))
  tr = tr.insert(pos, paraType.create())
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView())
  return true
}

function handleCodeKey(view: EditorView, event: KeyboardEvent, depth: number): boolean {
  const { key, shiftKey, ctrlKey, metaKey, altKey } = event
  if (ctrlKey || metaKey || altKey) {
    return key === 'Enter' && !altKey && isStrictModModifier(event) && insertParagraphBesideCode(view, depth, 'after')
  }
  if (shiftKey) {
    if (key !== 'Enter') return false
    // Milkdown filters hardbreak transactions inside code blocks.
    view.dispatch(view.state.tr.insertText('\n').scrollIntoView())
    return true
  }
  const { doc, selection, schema } = view.state
  if (!selection.empty) return false
  const { $from } = selection
  const atEnd = $from.parentOffset === $from.parent.content.size
  if (key === 'Enter') {
    return atEnd && $from.parent.textContent.endsWith('\n\n') && insertParagraphBesideCode(view, depth, 'after', 2)
  }
  if (key === 'Backspace' && !$from.parent.content.size && schema.nodes.paragraph) {
    return setBlockType(schema.nodes.paragraph)(view.state, view.dispatch)
  }
  const before = key === 'ArrowUp' && $from.parentOffset === 0
  const after = key === 'ArrowDown' && atEnd
  if (!before && !after) return false
  const edge = before ? $from.before(depth) : $from.after(depth)
  return !Selection.findFrom(doc.resolve(edge), before ? -1 : 1, true)
    && insertParagraphBesideCode(view, depth, before ? 'before' : 'after')
}

export function handleBlockKey(
  view: EditorView, event: KeyboardEvent, documentShortcuts: boolean, addRowAfter?: () => boolean,
): boolean {
  const { key, altKey, ctrlKey, metaKey, shiftKey } = event
  if (documentShortcuts && !view.composing && event.keyCode !== 229 && altKey && !ctrlKey && !metaKey && !shiftKey
    && (key === 'ArrowUp' || key === 'ArrowDown') && !isInTable(view.state)) {
    return moveDocumentBlocks(view, key === 'ArrowUp' ? -1 : 1)
  }
  if (key === 'Tab' && !ctrlKey && !metaKey && !altKey && !shiftKey && addRowAfter && isInTable(view.state)) {
    try {
      const rect = selectedRect(view.state)
      return rect.bottom === rect.map.height && rect.right === rect.map.width && addRowAfter()
    } catch { return false }
  }
  const depth = findEnclosingNodeDepth(view.state, 'code_block')
  if (depth !== -1) return handleCodeKey(view, event, depth)
  return key === 'Enter' && isStrictModModifier(event) && shiftKey && !altKey && toggleTaskItem(view)
}
