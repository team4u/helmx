import { useMemo, useRef, useState, type CompositionEvent, type RefObject } from 'react'
import type { TemplateSlotFormat } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '../../use-isomorphic-layout-effect.js'
import type { CompletionPopoverMeasurable, CompletionPopoverRectLike } from '../CompletionPopoverShell.js'
import { isPlainNavKey, usePopoverOptions } from '../roving-nav.js'
import {
  buildPresetQuickToken, extractSlashCommandQuery, filterMarkdownSlashCommands,
  filterTemplateSlotPresets, hasTrailingDoubleBraceTrigger, type MarkdownEditorSlashCommand,
} from './config.js'
import type { MarkdownEditorCursorContext, MarkdownWysiwygEditorInstance } from './types.js'

type Completion = { kind: 'slot'; source: boolean } | { kind: 'slash'; query: string }

function sameCompletion(a: Completion | null, b: Completion | null): boolean {
  if (!a || !b) return a === b
  if (a.kind === 'slot') return b.kind === 'slot' && a.source === b.source
  return b.kind === 'slash' && a.query === b.query
}

interface CompletionOptions {
  source: boolean
  slots: boolean
  slash: boolean
  formats?: readonly TemplateSlotFormat[]
  commands?: readonly MarkdownEditorSlashCommand[]
  upload?: () => void
  editorRef: RefObject<MarkdownWysiwygEditorInstance | null>
  surfaceRef: RefObject<HTMLElement | null>
  getCursorContext: () => MarkdownEditorCursorContext
  replaceBeforeCursor: (count: number, text: string) => void
}

function readCaretRect(surface: HTMLElement | null): CompletionPopoverRectLike | null {
  const selection = surface?.ownerDocument.getSelection()
  if (!surface || !selection?.rangeCount) return null
  const range = selection.getRangeAt(0)
  if (!surface.contains(range.commonAncestorContainer)) return null
  const rect = range.getBoundingClientRect?.()
  return rect && (rect.top || rect.left || rect.height) ? rect : null
}

export function useEditorCompletions({
  source, slots, slash, formats, commands, upload, editorRef, surfaceRef, getCursorContext, replaceBeforeCursor,
}: CompletionOptions) {
  const [menu, setMenu] = useState<Completion | null>(null)
  const [builderOpen, setBuilderOpen] = useState(false)
  const composing = useRef(false)
  const dismissed = useRef<string | null>(null)
  const lastRect = useRef<CompletionPopoverRectLike | null>(null)
  const presets = useMemo(() => filterTemplateSlotPresets(formats), [formats])
  const query = menu?.kind === 'slash' ? menu.query : null
  const allowUpload = upload !== undefined
  const items = useMemo(() => query === null ? [] : filterMarkdownSlashCommands(query, { allowUpload, additionalCommands: commands }),
    [query, allowUpload, commands])

  useIsomorphicLayoutEffect(() => {
    composing.current = false
    dismissed.current = null
    lastRect.current = null
  }, [source])

  if (menu?.kind === 'slot' && (!slots || source !== menu.source)) setMenu(null)
  if (menu?.kind === 'slash' && (!slash || source || !items.length)) setMenu(null)
  if (!slots && builderOpen) setBuilderOpen(false)

  const anchor: CompletionPopoverMeasurable = {
    contextElement: surfaceRef.current ?? undefined,
    getBoundingClientRect() {
      const live = readCaretRect(surfaceRef.current)
      if (live) lastRect.current = live
      if (lastRect.current) return lastRect.current
      const box = surfaceRef.current?.getBoundingClientRect()
      const positioned = box && (box.width || box.height || box.top || box.left)
      const top = positioned ? box.top + 36 : 0, left = positioned ? box.left + 12 : 0
      return { top, left, bottom: top + 20, right: left + 1, width: 1, height: 20 }
    },
  }

  function completionAt(ctx: MarkdownEditorCursorContext): Completion | null {
    if (slots && !ctx.hasSelection && hasTrailingDoubleBraceTrigger(ctx.textBeforeCursor, ctx.textAfterCursor)) {
      return { kind: 'slot', source }
    }
    const command = slash && !source ? extractSlashCommandQuery(ctx) : null
    return command === null ? null : { kind: 'slash', query: command }
  }

  function sync(ctx: MarkdownEditorCursorContext, reason: 'edit' | 'selection') {
    const next = completionAt(ctx)
    if (!next) dismissed.current = null
    // Cursor movement can refine or close an existing list. Only an edit may open one.
    const allowOpen = reason === 'edit' && !composing.current && dismissed.current !== ctx.textBeforeCursor
    if (next?.kind !== 'slash') lastRect.current = null
    else if (allowOpen || menu?.kind === 'slash') lastRect.current = readCaretRect(surfaceRef.current) ?? lastRect.current
    setMenu(prev => {
      if (sameCompletion(prev, next)) return prev
      return allowOpen || prev?.kind === next?.kind ? next : null
    })
  }

  function dismiss() {
    dismissed.current = getCursorContext().textBeforeCursor
    lastRect.current = null
    setMenu(null)
  }

  function pick(index: number) {
    if (!menu) return
    lastRect.current = null
    dismissed.current = null
    setMenu(null)
    if (!sameCompletion(menu, completionAt(getCursorContext()))) return
    if (menu.kind === 'slot') {
      const preset = presets[index]
      if (!preset && index !== presets.length) return
      replaceBeforeCursor(2, preset ? buildPresetQuickToken(preset) : '')
      if (!preset) setBuilderOpen(true)
      return
    }
    const item = items[index], editor = editorRef.current
    if (!editor || !item) return
    editor.replaceBeforeCursor(menu.query.length + 1, '')
    if (item.onSelect) item.onSelect()
    else if (item.id === 'table') editor.insertTable()
    else if (item.alertKind) editor.insertAlert(item.alertKind)
    else if (item.id === 'mermaid') editor.insertCodeBlock('mermaid')
    else if (item.id === 'code-block') editor.insertCodeBlockWithLanguagePicker()
    else if (item.id === 'upload') upload?.()
  }

  const count = menu?.kind === 'slot' ? presets.length + 1 : items.length
  const nav = usePopoverOptions(count, !!menu, pick, 0, query === null ? menu?.kind : `${count}:${query}`)
  function onKeyDown(event: KeyboardEvent, ctx: MarkdownEditorCursorContext): boolean {
    if (!menu || !isPlainNavKey(event)) return false
    if (!sameCompletion(menu, completionAt(ctx))) {
      setMenu(null)
      return false
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dismiss()
    } else if (event.key === 'Tab' && nav.activeIndex >= 0) {
      event.preventDefault()
      nav.pickActive()
    } else nav.onKeyDown(event)
    return event.defaultPrevented
  }

  function onCompositionEnd(event: CompositionEvent<HTMLElement>) {
    composing.current = false
    const target = event.currentTarget
    // Some IMEs commit their final edit before compositionend.
    queueMicrotask(() => {
      if (target.isConnected && (source || editorRef.current)) sync(getCursorContext(), 'edit')
    })
  }

  return {
    open: menu !== null, sync, onKeyDown,
    composition: { onCompositionStart: () => { composing.current = true }, onCompositionEnd },
    builder: { open: builderOpen, onOpenChange: setBuilderOpen, allowedFormats: formats },
    quickPick: menu?.kind === 'slot' ? { nav, presets } : null,
    slashMenu: query !== null ? { open: true, query, items, nav, anchor, inputRef: surfaceRef, onClose: dismiss } : null,
  }
}
