import { useMemo, useRef, useState, type RefObject } from 'react'
import { useIsomorphicLayoutEffect } from '../../use-isomorphic-layout-effect.js'
import { EMPTY_FIND_MATCH_STATE } from './config.js'
import {
  extractFindSeedFromSelection, findClosestMatchIndex, findLiteralRangesInText,
  replaceAllInPlainText, stepMatchIndex,
} from './find-replace.js'
import type { MarkdownFindQuery, MarkdownWysiwygEditorInstance } from './types.js'

interface EditorFindOptions {
  enabled: boolean
  canEdit: boolean
  source: boolean
  editorRef: RefObject<MarkdownWysiwygEditorInstance | null>
  sourceRef: RefObject<HTMLTextAreaElement | null>
  selectionRef: RefObject<{ start: number; end: number }>
  value: string
  readValue: () => string
  onChange: (value: string) => void
  onOpen: () => void
  focusEditor: () => void
}

export function useEditorFind({
  enabled, canEdit, source, editorRef, sourceRef, selectionRef, value, readValue, onChange, onOpen, focusEditor,
}: EditorFindOptions) {
  const [visible, setVisible] = useState(false)
  const open = enabled && visible
  const [expanded, setExpanded] = useState(false)
  const [find, setFind] = useState<MarkdownFindQuery>({ query: '', matchCase: false })
  const [visualMatch, setVisualMatch] = useState(EMPTY_FIND_MATCH_STATE)
  const [sourceIndex, setSourceIndex] = useState<number | null>(null)
  const [selectionRequest, setSelectionRequest] = useState<{ anchor: number } | { index: number } | null>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const replaceInputRef = useRef<HTMLInputElement>(null)
  const pendingFocus = useRef<'find' | 'replace' | null>(null)

  const ranges = useMemo(() => open && source ? findLiteralRangesInText(value, find.query, find.matchCase) : [],
    [open, source, value, find])
  const activeIndex = useMemo(() => {
    if (selectionRequest && 'anchor' in selectionRequest) return findClosestMatchIndex(ranges, selectionRequest.anchor)
    const index = selectionRequest?.index ?? sourceIndex
    if (index !== null && ranges[index]) return index
    return findClosestMatchIndex(ranges, selectionRef.current.start)
  }, [ranges, selectionRequest, sourceIndex, selectionRef])

  useIsomorphicLayoutEffect(() => {
    if (!enabled) setVisible(false)
    if (source || !open) {
      editorRef.current?.clearFind()
      setVisualMatch(EMPTY_FIND_MATCH_STATE)
    }
    if (!source || !open) setSourceIndex(null)
    if (!open) pendingFocus.current = null
  }, [enabled, source, open, editorRef])

  function focus(target: 'find' | 'replace') {
    if (target === 'replace') setExpanded(true)
    const input = target === 'replace' ? replaceInputRef.current : findInputRef.current
    pendingFocus.current = input ? null : target
    input?.focus()
    input?.select()
  }
  useIsomorphicLayoutEffect(() => {
    if (pendingFocus.current) focus(pendingFocus.current)
  }, [open, expanded, find])

  // React moves the caret when it commits a new textarea value. Select after that write,
  // and only on a find action so typing in the document keeps its own selection.
  useIsomorphicLayoutEffect(() => {
    if (!selectionRequest) return
    setSelectionRequest(null)
    const match = ranges[activeIndex]
    if (!match) return
    setSourceIndex(activeIndex)
    selectionRef.current = { start: match.from, end: match.to }
    sourceRef.current?.setSelectionRange(match.from, match.to)
  }, [selectionRequest])

  function search(change: Partial<MarkdownFindQuery>) {
    const next = { ...find, ...change }
    setFind(next)
    if (source) {
      setSelectionRequest({ anchor: sourceRef.current?.selectionStart ?? selectionRef.current.start })
    } else if (next.query) {
      // A loading visual editor has no searchable body yet. Never search the raw YAML in its place.
      setVisualMatch(editorRef.current?.setFindQuery({ ...next, reveal: true }) ?? EMPTY_FIND_MATCH_STATE)
    } else {
      editorRef.current?.clearFind()
      setVisualMatch(EMPTY_FIND_MATCH_STATE)
    }
  }

  function openFind(options?: { replace?: boolean }): boolean {
    if (!enabled) return false
    const ta = sourceRef.current
    const selected = ta ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : editorRef.current?.getSelectedText() ?? ''
    const query = extractFindSeedFromSelection(selected) || find.query
    const replace = options?.replace && canEdit
    onOpen()
    setVisible(true)
    if (replace) setExpanded(true)
    search({ query })
    pendingFocus.current = replace && query ? 'replace' : 'find'
    return true
  }

  function close() {
    setVisible(false)
    focusEditor()
  }

  function onReady(editor: MarkdownWysiwygEditorInstance) {
    if (open && find.query) setVisualMatch(editor.setFindQuery({ ...find, reveal: false }))
  }

  // An imperative edit can precede React's controlled-value render.
  function sourceRanges(text: string) {
    return text === value ? ranges : findLiteralRangesInText(text, find.query, find.matchCase)
  }

  function step(dir: 1 | -1) {
    if (source) {
      const matches = sourceRanges(readValue())
      setSelectionRequest({ index: stepMatchIndex(matches.length, activeIndex, dir) })
    } else {
      const editor = editorRef.current
      if (editor) setVisualMatch(dir === 1 ? editor.findNextMatch() : editor.findPrevMatch())
    }
  }

  function replace(replacement: string, all: boolean) {
    const { query, matchCase } = find
    if (!canEdit || !query) return
    if (!source) {
      const editor = editorRef.current
      if (editor) setVisualMatch(all ? editor.replaceAllMatches(replacement).state : editor.replaceCurrentMatch(replacement))
      return
    }
    const text = readValue()
    let next: string
    let anchor = 0
    if (all) {
      const result = replaceAllInPlainText(text, query, replacement, matchCase)
      if (!result.count) return
      next = result.nextText
    } else {
      const matches = sourceRanges(text)
      const target = matches[activeIndex] ?? matches[0]
      if (!target) return
      next = text.slice(0, target.from) + replacement + text.slice(target.to)
      anchor = target.from + replacement.length
    }
    onChange(next)
    setSelectionRequest({ anchor })
  }

  return {
    openFind, onReady, onFindMatchChange: setVisualMatch,
    bar: {
      open, canEdit, expanded, ...find, ...(source ? { count: ranges.length, activeIndex } : visualMatch),
      findInputRef, replaceInputRef, focus, collapse: () => setExpanded(false), search, step, replace, onClose: close,
    },
  }
}
