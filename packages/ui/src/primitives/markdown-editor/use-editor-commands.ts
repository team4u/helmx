import { useMemo, useRef, useState, type RefObject } from 'react'
import { useIsomorphicLayoutEffect } from '../../use-isomorphic-layout-effect.js'
import type { MarkdownEditorHandle, MarkdownEditorMode } from '../MarkdownEditor.js'
import { isMarkdownFenceClose, matchMarkdownFenceOpen, type FenceMarkerState } from '../markdown-syntax.js'
import { EMPTY_ACTIVE_STATE } from './config.js'
import { applyInlineMarkToSource, applyLinkToSource, type MarkdownEditorKeyIntent, type SourceTextEdit } from './keymap.js'
import type { MarkdownEditorCursorContext, MarkdownWysiwygEditorInstance } from './types.js'
import type { useEditorDocument } from './use-editor-document.js'

const STRUCTURED_SOURCE_LINE_RE = /^[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?|\|)/
const FENCE_OPTIONS = { allowTabIndent: true }

export function computeSourceCursorContext(text: string, selectionStart: number, selectionEnd: number): MarkdownEditorCursorContext {
  const start = Math.max(0, Math.min(selectionStart, text.length))
  const end = Math.max(start, Math.min(selectionEnd, text.length))
  const empty = start === end
  const before = text.slice(0, start)
  const lines = before.split('\n')
  let fence: FenceMarkerState | null = null
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!
    if (!fence) fence = matchMarkdownFenceOpen(line, FENCE_OPTIONS)
    else if (isMarkdownFenceClose(line, fence, FENCE_OPTIONS)) fence = null
  }
  return {
    textBeforeCursor: before, textAfterCursor: text.slice(end),
    hasSelection: !empty, hasTextSelection: !empty && text.slice(start, end).trim() !== '',
    isAtDocStart: empty && start === 0, isAtDocEnd: empty && end === text.length,
    inStructuredBlock: !!fence || STRUCTURED_SOURCE_LINE_RE.test(lines.at(-1) ?? ''),
  }
}

const escapeLabel = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')

type CommandInput = Pick<MarkdownEditorHandle, 'setMode' | 'openFind'> & {
  mode: MarkdownEditorMode
  document: ReturnType<typeof useEditorDocument>
  editorRef: RefObject<MarkdownWysiwygEditorInstance | null>
  loading: boolean
  onCursorContextChange?: (ctx: MarkdownEditorCursorContext) => void
}

export function useEditorCommands(input: CommandInput) {
  const sourceRef = useRef<HTMLTextAreaElement>(null)
  const selectionRef = useRef({ start: 0, end: 0 })
  const pendingFocus = useRef<{ pos?: 'start' | 'end' } | null>(null)
  const pendingEdit = useRef<SourceTextEdit | null>(null)
  const [request, setRequest] = useState<(SourceTextEdit & { focus: boolean }) | null>(null)
  const latest = useRef(input)
  useIsomorphicLayoutEffect(() => {
    latest.current = input
    if (input.mode === 'source') pendingFocus.current = null
  })

  // React commits the textarea value before restoring the caret. A batch of commands shares
  // the pending selection, and only the final edit may focus or notify the host.
  useIsomorphicLayoutEffect(() => {
    if (!request || request !== pendingEdit.current) return
    pendingEdit.current = null
    setRequest(null)
    const ta = sourceRef.current
    if (!ta || input.document.readValue() !== request.next) return
    if (request.focus) ta.focus()
    ta.setSelectionRange(request.from, request.to)
    input.onCursorContextChange?.(computeSourceCursorContext(request.next, request.from, request.to))
  }, [request])

  function scheduleSelection(edit: SourceTextEdit, focus: boolean) {
    const next = { ...edit, focus }
    selectionRef.current = { start: edit.from, end: edit.to }
    pendingEdit.current = next
    setRequest(next)
  }

  function commit(edit: SourceTextEdit, focus = true) {
    scheduleSelection(edit, focus)
    latest.current.document.changeSource(edit.next)
  }

  function sourceSelection() {
    const pending = pendingEdit.current
    if (pending) return { start: pending.from, end: pending.to }
    const ta = sourceRef.current
    return ta ? { start: ta.selectionStart, end: ta.selectionEnd } : selectionRef.current
  }

  function applySourceShortcut(ta: HTMLTextAreaElement, intent: MarkdownEditorKeyIntent | null) {
    if (intent !== 'bold' && intent !== 'italic' && intent !== 'strike' && intent !== 'inlineCode' && intent !== 'link') return false
    const { value, selectionStart, selectionEnd } = ta
    commit(intent === 'link' ? applyLinkToSource(value, selectionStart, selectionEnd) : applyInlineMarkToSource(value, selectionStart, selectionEnd, intent))
    return true
  }

  const handle = useMemo<MarkdownEditorHandle>(() => {
    const currentEditor = () => latest.current.mode === 'wysiwyg' ? latest.current.editorRef.current : null
    function replaceBeforeCursor(count: number, fragment: string) {
      const remove = Math.max(0, count)
      const editor = currentEditor()
      if (editor) return editor.replaceBeforeCursor(remove, fragment)
      const { document, mode } = latest.current
      if (mode === 'wysiwyg') {
        // While Milkdown is loading, edits append to the draft body without consuming YAML.
        const body = document.readBody()
        document.changeBody(body.slice(0, Math.max(0, body.length - remove)) + fragment)
        return
      }
      const text = document.readValue()
      const selection = sourceSelection()
      const end = Math.min(selection.end, text.length)
      const start = Math.max(0, Math.min(selection.start, end) - remove)
      const caret = start + fragment.length
      commit({ next: text.slice(0, start) + fragment + text.slice(end), from: caret, to: caret })
    }
    return {
      focus(pos) {
        if (latest.current.mode === 'wysiwyg') {
          const editor = currentEditor()
          if (editor && !latest.current.loading) editor.focus(pos)
          else pendingFocus.current = { pos }
          return
        }
        const ta = sourceRef.current
        if (!ta) return
        ta.focus()
        if (pos) {
          const pending = pendingEdit.current
          const offset = pos === 'start' ? 0 : (pending?.next ?? ta.value).length
          if (pending) return scheduleSelection({ next: pending.next, from: offset, to: offset }, true)
          ta.setSelectionRange(offset, offset)
          selectionRef.current = { start: offset, end: offset }
        }
      },
      focusAtPoint(point, options) {
        if (latest.current.mode === 'wysiwyg') return !latest.current.loading && (currentEditor()?.focusAtPoint(point, options) ?? false)
        const ta = sourceRef.current
        if (!ta) return false
        try { ta.focus({ preventScroll: true }); return true } catch { try { ta.focus(); return true } catch { return false } }
      },
      selectDomRange: range => !latest.current.loading && (currentEditor()?.selectDomRange(range) ?? false),
      getCursorContext() {
        const editor = currentEditor()
        if (editor) return editor.getCursorContext()
        const { mode, document } = latest.current
        if (mode === 'wysiwyg') {
          const body = document.readBody()
          return computeSourceCursorContext(body, body.length, body.length)
        }
        const { start, end } = sourceSelection()
        return computeSourceCursorContext(document.readValue(), start, end)
      },
      replaceBeforeCursor,
      insertText(fragment) {
        if (!fragment) return
        const editor = currentEditor()
        if (editor) editor.insertText(fragment)
        else replaceBeforeCursor(0, fragment)
      },
      insertImage(attrs) {
        const src = attrs.src.trim()
        if (!src) return
        const editor = currentEditor()
        if (editor) editor.insertImage({ ...attrs, src })
        else replaceBeforeCursor(0, `![${escapeLabel(attrs.alt ?? '')}](${src})`)
      },
      insertLink(attrs) {
        const href = attrs.href.trim()
        if (!href) return
        const editor = currentEditor()
        if (editor) editor.insertLink({ ...attrs, href })
        else replaceBeforeCursor(attrs.replaceBefore ?? 0, `[${escapeLabel(attrs.text.trim() || href)}](${href})`)
      },
      replaceAllPlainText(next) {
        if (latest.current.mode === 'source') commit({ next, from: next.length, to: next.length })
        else latest.current.document.replaceAllPlainText(next, currentEditor())
      },
      applyMarkdownEdit(next) {
        if (latest.current.mode === 'wysiwyg') return latest.current.document.applyMarkdownEdit(next, currentEditor())
        const { start, end } = sourceSelection()
        commit({ next, from: Math.min(start, next.length), to: Math.min(end, next.length) }, false)
      },
      setCodeBlockLanguage: (pos, lang) => currentEditor()?.setCodeBlockLanguage(pos, lang),
      openFind: opts => latest.current.openFind(opts),
      getActiveState: () => currentEditor()?.getActiveState() ?? EMPTY_ACTIVE_STATE,
      getMode: () => latest.current.mode,
      setMode: mode => latest.current.setMode(mode),
      getMarkdown: () => latest.current.document.getMarkdown(currentEditor()),
    }
  }, [])

  function onReady(editor: MarkdownWysiwygEditorInstance) {
    const focus = pendingFocus.current
    pendingFocus.current = null
    if (focus) editor.focus(focus.pos)
  }

  return { handle, sourceRef, selectionRef, applySourceShortcut, onReady }
}
