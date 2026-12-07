/**
 * Thin Notes domain wrapper around `@helmx/ui` `<MarkdownEditor variant="document" />` for `builtin:notes`.
 *
 * - Preserves YAML frontmatter (comments, custom fields, BOM, CRLF/LF) and trailing
 *   `### 原始记录` verbatim via lossless 3-segment splitting (`note-segments.ts`);
 * - Renders frameless inline frontmatter title input or quiet fallback title (`headerSlot`),
 *   collapsible read-only `### 原始记录` `MarkdownView` (`belowEditorSlot`), unclosed-YAML
 *   Source-mode lock (`forceSourceFallback` + `warningSlot`), and transient upload status (`footerSlot`);
 * - Wires Vault asset uploads (`onUploadFiles` -> `POST /assets`), authenticated image
 *   previews (`resolveImageSrc`), `Mod+Click` note links (`onLinkClick`), and `Cmd/Ctrl+S`
 *   (`onSave`); `<KeepAliveBoundary>` keep-alive teardown is handled inside `<MarkdownEditor>`.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './editor.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  Callout,
  HelmxIcon,
  MarkdownEditor,
  UiLocaleProvider,
  resolveLocalizedText,
  type MarkdownEditorCursorContext,
  type MarkdownEditorHandle,
  type MarkdownEditorLoader,
  type MarkdownEditorMode,
  type MarkdownEditorResolvedImage,
} from '@helmx/ui'
import { MarkdownView, usePluginLocale } from '@helmx/plugin-client'
import { NOTES_EDITOR_COPY } from './editor-copy.ts'
import { NOTES_COPY } from './copy.ts'
import {
  extractNoteAssetLinks,
  removeAssetReferencesFromMarkdown,
  type UploadedVaultAsset,
} from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import {
  NoteLinkCompleter,
  type NoteLinkCompleterAnchorRect,
  type NoteLinkCompleterItem,
} from './NoteLinkCompleter.tsx'
import {
  SelectionRewriteCard,
  type SelectionRewritePresetId,
} from './SelectionRewriteCard.tsx'
import {
  NOTES_DEFAULT_VAULT_ID,
  buildClientNoteMarkdownLink,
  startsWithMarkdownH1,
} from './models.ts'
import {
  joinNoteSegments,
  splitNoteSegments,
  updateFrontmatterTitle,
} from './note-segments.ts'
import { isModEnterKey, isPlainEscapeKey } from './shortcuts.ts'

export type NoteEditorMode = MarkdownEditorMode

export interface NoteRewriteRequest {
  text: string
  preset?: SelectionRewritePresetId
  instruction?: string
}

export interface NoteWysiwygEditorProps {
  vaultId?: string
  notePath?: string
  noteTitle?: string
  originalContent: string
  draftContent: string
  saving: boolean
  isDirty: boolean
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onDraftChange: (nextFullContent: string) => void
  onSave: () => void
  onCompleteEdit?: () => void
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  resolveImageSrc?: (src: string, signal: AbortSignal) => Promise<MarkdownEditorResolvedImage | null>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  onStageRemoveAsset?: (assetPath: string) => void
  onSearchNotes?: (query: string) => Promise<NoteLinkCompleterItem[]>
  onRewriteSelection?: (request: NoteRewriteRequest) => Promise<string>
  loader?: MarkdownEditorLoader
}

const DOUBLE_BRACKET_TRIGGER_RE = /\[\[([^\[\]\n]*)$/
const REWRITE_PRESET_IDS: ReadonlySet<string> = new Set(['concise', 'polish', 'bullets'])

function replaceLastOccurrenceBeforeOffset(
  haystack: string,
  needle: string,
  replacement: string,
  approxEndOffset?: number,
): string | null {
  if (needle === '') return null
  const searchFrom =
    approxEndOffset !== undefined
      ? Math.min(haystack.length, Math.max(0, approxEndOffset))
      : haystack.length
  const idx = haystack.lastIndexOf(needle, searchFrom)
  if (idx !== -1) {
    return `${haystack.slice(0, idx)}${replacement}${haystack.slice(idx + needle.length)}`
  }
  const fallbackIdx = haystack.lastIndexOf(needle)
  if (fallbackIdx === -1) return null
  return `${haystack.slice(0, fallbackIdx)}${replacement}${haystack.slice(fallbackIdx + needle.length)}`
}

function getCaretViewportRect(container: HTMLElement | null): NoteLinkCompleterAnchorRect | null {
  if (typeof window === 'undefined') return null
  const selection = window.getSelection?.()
  if (selection !== null && selection !== undefined && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0)
    const rect = range.getBoundingClientRect?.()
    if (rect !== undefined && (rect.top !== 0 || rect.left !== 0 || rect.height !== 0)) {
      return {
        top: rect.bottom + 6,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      }
    }
  }
  const box = container?.getBoundingClientRect?.()
  if (box !== undefined && (box.top !== 0 || box.left !== 0)) {
    return { top: box.top + 56, left: box.left + 24 }
  }
  return null
}

function readSelectedEditorText(container: HTMLElement | null): {
  text: string
  sourceStart: number | null
  sourceEnd: number | null
} {
  if (container !== null) {
    const ta = container.querySelector('textarea')
    if (ta !== null && ta.selectionEnd > ta.selectionStart) {
      return {
        text: ta.value.slice(ta.selectionStart, ta.selectionEnd),
        sourceStart: ta.selectionStart,
        sourceEnd: ta.selectionEnd,
      }
    }
  }
  if (typeof window !== 'undefined') {
    const sel = window.getSelection?.()
    if (sel !== null && sel !== undefined && !sel.isCollapsed && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0)
      if (container === null || container.contains(range.commonAncestorContainer)) {
        const text = sel.toString()
        if (text.trim() !== '') {
          return { text, sourceStart: null, sourceEnd: null }
        }
      }
    }
  }
  return { text: '', sourceStart: null, sourceEnd: null }
}

export function NoteWysiwygEditor({
  vaultId = NOTES_DEFAULT_VAULT_ID,
  notePath,
  noteTitle,
  originalContent,
  draftContent,
  saving: _saving,
  isDirty,
  reloadSeq = 0,
  initialFocus = null,
  portalContainer: _portalContainer,
  onDraftChange,
  onSave,
  onCompleteEdit,
  onLinkClick,
  resolveImageSrc,
  onUploadAsset,
  onStageRemoveAsset,
  onSearchNotes,
  onRewriteSelection,
  loader,
}: NoteWysiwygEditorProps): ReactNode {
  const locale = usePluginLocale()
  const t = useCallback(
    (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale),
    [locale],
  )

  const segments = useMemo(() => splitNoteSegments(draftContent), [draftContent])

  const [mode, setMode] = useState<NoteEditorMode>(() =>
    splitNoteSegments(draftContent).hasUnclosedFrontmatter ? 'source' : 'wysiwyg',
  )
  const [unclosedWarning, setUnclosedWarning] = useState<boolean>(() =>
    splitNoteSegments(draftContent).hasUnclosedFrontmatter,
  )
  const [rawOpen, setRawOpen] = useState<boolean>(false)
  const [uploadingCount, setUploadingCount] = useState<number>(0)

  // `[[` pure standard Markdown link completer state
  const [linkCompleterOpen, setLinkCompleterOpen] = useState(false)
  const [linkQuery, setLinkQuery] = useState('')
  const [linkItems, setLinkItems] = useState<NoteLinkCompleterItem[]>([])
  const [linkLoading, setLinkLoading] = useState(false)
  const [linkAnchorRect, setLinkAnchorRect] = useState<NoteLinkCompleterAnchorRect | null>(null)
  const linkSearchReqSeqRef = useRef(0)
  const linkTriggerInfoRef = useRef<{ query: string; textBeforeLength: number } | null>(null)

  // Transient selection AI rewrite state (never mutates draft until user clicks Accept)
  const [hasEditorSelection, setHasEditorSelection] = useState(false)
  const [rewriteOpen, setRewriteOpen] = useState(false)
  const [rewriteOriginalText, setRewriteOriginalText] = useState('')
  const [rewriteProposedText, setRewriteProposedText] = useState<string | null>(null)
  const [rewriteLoading, setRewriteLoading] = useState(false)
  const [rewriteError, setRewriteError] = useState<string | null>(null)
  const [rewriteInstruction, setRewriteInstruction] = useState('')
  const rewriteSelectionRangeRef = useRef<{ sourceStart: number | null; sourceEnd: number | null }>({
    sourceStart: null,
    sourceEnd: null,
  })
  const rewriteReqSeqRef = useRef(0)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MarkdownEditorHandle | null>(null)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const didAutoFocusRef = useRef(false)
  const segmentsRef = useRef(segments)
  segmentsRef.current = segments
  const draftContentRef = useRef(draftContent)
  draftContentRef.current = draftContent
  const modeRef = useRef(mode)
  modeRef.current = mode

  const originalTrailingNewlineRef = useRef<boolean>(
    splitNoteSegments(originalContent).body.endsWith('\n'),
  )
  const prevReloadSeqRef = useRef<number>(reloadSeq)
  const prevNotePathRef = useRef<string | undefined>(notePath)

  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty
  const initialFocusRef = useRef(initialFocus)
  initialFocusRef.current = initialFocus
  const onDraftChangeRef = useRef(onDraftChange)
  onDraftChangeRef.current = onDraftChange
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const onCompleteEditRef = useRef(onCompleteEdit)
  onCompleteEditRef.current = onCompleteEdit
  const onLinkClickRef = useRef(onLinkClick)
  onLinkClickRef.current = onLinkClick
  const onUploadAssetRef = useRef(onUploadAsset)
  onUploadAssetRef.current = onUploadAsset
  const onStageRemoveAssetRef = useRef(onStageRemoveAsset)
  onStageRemoveAssetRef.current = onStageRemoveAsset
  const onSearchNotesRef = useRef(onSearchNotes)
  onSearchNotesRef.current = onSearchNotes
  const onRewriteSelectionRef = useRef(onRewriteSelection)
  onRewriteSelectionRef.current = onRewriteSelection
  const linkCompleterOpenRef = useRef(linkCompleterOpen)
  linkCompleterOpenRef.current = linkCompleterOpen
  const rewriteOpenRef = useRef(rewriteOpen)
  rewriteOpenRef.current = rewriteOpen
  const vaultIdRef = useRef(vaultId)
  vaultIdRef.current = vaultId
  const notePathRef = useRef(notePath)
  notePathRef.current = notePath

  // Reset editor state cleanly ONLY on explicit disk reload or note path change (never on auto-save).
  useEffect(() => {
    if (reloadSeq === prevReloadSeqRef.current && notePath === prevNotePathRef.current) return
    prevReloadSeqRef.current = reloadSeq
    prevNotePathRef.current = notePath
    originalTrailingNewlineRef.current = splitNoteSegments(originalContent).body.endsWith('\n')
    setRawOpen(false)
    const nextUnclosed = splitNoteSegments(draftContent).hasUnclosedFrontmatter
    setUnclosedWarning(nextUnclosed)
    if (nextUnclosed) {
      setMode('source')
    }
  }, [reloadSeq, notePath, originalContent, draftContent])

  // Auto-focus title (on New Note) or body (on Edit) once when editor enters edit mode.
  useEffect(() => {
    if (didAutoFocusRef.current) return
    const target = initialFocusRef.current
    if (target === null || target === undefined) return
    didAutoFocusRef.current = true
    if (target === 'title' && titleInputRef.current !== null) {
      titleInputRef.current.focus()
      return
    }
    editorRef.current?.focus('start')
  }, [])

  // Clear unclosed YAML warning once fixed in Source mode; guard WYSIWYG if frontmatter is unclosed.
  useEffect(() => {
    if (unclosedWarning && !segments.hasUnclosedFrontmatter) {
      setUnclosedWarning(false)
    }
    if (mode === 'wysiwyg' && segments.hasUnclosedFrontmatter) {
      setUnclosedWarning(true)
      setMode('source')
    }
  }, [mode, unclosedWarning, segments.hasUnclosedFrontmatter])

  const handleModeChange = useCallback(
    (nextMode: NoteEditorMode): void => {
      if (nextMode === 'wysiwyg') {
        const parsed = splitNoteSegments(draftContentRef.current)
        if (parsed.hasUnclosedFrontmatter) {
          setUnclosedWarning(true)
          return
        }
        setUnclosedWarning(false)
        setMode('wysiwyg')
        return
      }
      setMode('source')
    },
    [],
  )

  const handleEditorChange = useCallback((nextValue: string): void => {
    if (modeRef.current === 'source') {
      draftContentRef.current = nextValue
      onDraftChangeRef.current(nextValue)
      return
    }
    const latest = segmentsRef.current
    const normalizedBody =
      latest.rawRecordSuffix === '' &&
      !originalTrailingNewlineRef.current &&
      nextValue.endsWith('\n')
        ? nextValue.slice(0, -1)
        : nextValue
    const nextFull = joinNoteSegments({
      bom: latest.bom,
      eol: latest.eol,
      frontmatterPrefix: latest.frontmatterPrefix,
      body: normalizedBody,
      rawRecordSuffix: latest.rawRecordSuffix,
    })
    draftContentRef.current = nextFull
    onDraftChangeRef.current(nextFull)
  }, [])

  const handleTitleChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const latest = segmentsRef.current
    const nextPrefix = updateFrontmatterTitle(latest.frontmatterPrefix, event.target.value)
    const nextFull = joinNoteSegments({
      bom: latest.bom,
      eol: latest.eol,
      frontmatterPrefix: nextPrefix,
      body: latest.body,
      rawRecordSuffix: latest.rawRecordSuffix,
    })
    draftContentRef.current = nextFull
    onDraftChangeRef.current(nextFull)
  }, [])

  const triggerSaveShortcut = useCallback((): void => {
    if (isDirtyRef.current) {
      onSaveRef.current()
    }
  }, [])

  const closeLinkCompleter = useCallback((): void => {
    linkSearchReqSeqRef.current += 1
    linkTriggerInfoRef.current = null
    setLinkCompleterOpen(false)
    setLinkLoading(false)
  }, [])

  const openRewriteForCurrentSelection = useCallback((): boolean => {
    if (onRewriteSelectionRef.current === undefined) return false
    const captured = readSelectedEditorText(containerRef.current)
    if (captured.text.trim() === '') return false
    rewriteReqSeqRef.current += 1
    rewriteSelectionRangeRef.current = {
      sourceStart: captured.sourceStart,
      sourceEnd: captured.sourceEnd,
    }
    setRewriteOriginalText(captured.text)
    setRewriteProposedText(null)
    setRewriteError(null)
    setRewriteLoading(false)
    setRewriteInstruction('')
    setRewriteOpen(true)
    return true
  }, [])

  const handleRunRewrite = useCallback((presetOrInstruction: SelectionRewritePresetId | string): void => {
    const runner = onRewriteSelectionRef.current
    if (runner === undefined) return
    const original = rewriteOriginalText
    if (original.trim() === '') return
    const reqId = (rewriteReqSeqRef.current += 1)
    setRewriteLoading(true)
    setRewriteError(null)
    const request: NoteRewriteRequest = REWRITE_PRESET_IDS.has(presetOrInstruction)
      ? { text: original, preset: presetOrInstruction as SelectionRewritePresetId }
      : { text: original, instruction: presetOrInstruction }
    void runner(request)
      .then((proposed) => {
        if (rewriteReqSeqRef.current !== reqId) return
        setRewriteProposedText(proposed)
        setRewriteLoading(false)
      })
      .catch((err: unknown) => {
        if (rewriteReqSeqRef.current !== reqId) return
        setRewriteError(err instanceof Error ? err.message : String(err))
        setRewriteLoading(false)
      })
  }, [rewriteOriginalText])

  const handleDiscardRewrite = useCallback((): void => {
    rewriteReqSeqRef.current += 1
    setRewriteOpen(false)
    setRewriteLoading(false)
    setRewriteError(null)
    setRewriteProposedText(null)
  }, [])

  const handleAcceptRewrite = useCallback((proposedText: string): void => {
    const original = rewriteOriginalText
    const { sourceStart, sourceEnd } = rewriteSelectionRangeRef.current
    setRewriteOpen(false)
    setRewriteLoading(false)
    setRewriteError(null)
    setRewriteProposedText(null)

    if (modeRef.current === 'source') {
      const current = draftContentRef.current
      let nextFull: string | null = null
      if (
        sourceStart !== null &&
        sourceEnd !== null &&
        sourceStart >= 0 &&
        sourceEnd <= current.length &&
        current.slice(sourceStart, sourceEnd) === original
      ) {
        nextFull = `${current.slice(0, sourceStart)}${proposedText}${current.slice(sourceEnd)}`
      } else {
        nextFull = replaceLastOccurrenceBeforeOffset(current, original, proposedText)
      }
      if (nextFull !== null) {
        if (editorRef.current !== null) {
          editorRef.current.applyMarkdownEdit(nextFull)
        } else {
          draftContentRef.current = nextFull
          onDraftChangeRef.current(nextFull)
        }
      }
      return
    }

    // WYSIWYG mode: apply single atomic ProseMirror markdown edit so Cmd/Ctrl+Z undoes cleanly.
    const latest = splitNoteSegments(draftContentRef.current)
    const replacedBody = replaceLastOccurrenceBeforeOffset(latest.body, original, proposedText)
    if (replacedBody !== null && editorRef.current !== null) {
      editorRef.current.applyMarkdownEdit(replacedBody)
      return
    }
    if (editorRef.current !== null) {
      editorRef.current.insertText(proposedText)
      return
    }
    if (replacedBody !== null) {
      const nextFull = joinNoteSegments({
        bom: latest.bom,
        eol: latest.eol,
        frontmatterPrefix: latest.frontmatterPrefix,
        body: replacedBody,
        rawRecordSuffix: latest.rawRecordSuffix,
      })
      draftContentRef.current = nextFull
      onDraftChangeRef.current(nextFull)
    }
  }, [rewriteOriginalText])

  const handlePickNoteLink = useCallback((item: NoteLinkCompleterItem): void => {
    const trigger = linkTriggerInfoRef.current
    closeLinkCompleter()
    if (trigger === null) return

    const currentVault = vaultIdRef.current
    const currentPath = notePathRef.current ?? ''
    const mdLink = buildClientNoteMarkdownLink(
      currentVault,
      currentPath,
      item.vault,
      item.path,
      item.title,
    )
    const rawTriggerToken = `[[${trigger.query}`

    if (modeRef.current === 'source') {
      if (editorRef.current !== null) {
        editorRef.current.replaceBeforeCursor(rawTriggerToken.length, mdLink)
        return
      }
      const nextFull = replaceLastOccurrenceBeforeOffset(
        draftContentRef.current,
        rawTriggerToken,
        mdLink,
        trigger.textBeforeLength,
      )
      if (nextFull !== null) {
        draftContentRef.current = nextFull
        onDraftChangeRef.current(nextFull)
      }
      return
    }

    // WYSIWYG mode: replace `[[<query>` with pure standard Markdown link via applyMarkdownEdit
    // so Milkdown parses a real link node (NEVER `[[WikiLink]]`) in a single undoable step.
    const latest = splitNoteSegments(draftContentRef.current)
    const nextBody = replaceLastOccurrenceBeforeOffset(
      latest.body,
      rawTriggerToken,
      mdLink,
      trigger.textBeforeLength,
    )
    if (nextBody !== null && editorRef.current !== null) {
      editorRef.current.applyMarkdownEdit(nextBody)
      return
    }
    if (editorRef.current !== null) {
      editorRef.current.replaceBeforeCursor(rawTriggerToken.length, mdLink)
    } else if (nextBody !== null) {
      const nextFull = joinNoteSegments({
        bom: latest.bom,
        eol: latest.eol,
        frontmatterPrefix: latest.frontmatterPrefix,
        body: nextBody,
        rawRecordSuffix: latest.rawRecordSuffix,
      })
      draftContentRef.current = nextFull
      onDraftChangeRef.current(nextFull)
    }
  }, [closeLinkCompleter])

  const handleCursorContextChange = useCallback((cursorCtx: MarkdownEditorCursorContext): void => {
    setHasEditorSelection(cursorCtx.hasSelection === true)

    const searchFn = onSearchNotesRef.current
    if (searchFn === undefined || cursorCtx.inStructuredBlock) {
      if (linkCompleterOpenRef.current) {
        closeLinkCompleter()
      }
      return
    }

    const match = DOUBLE_BRACKET_TRIGGER_RE.exec(cursorCtx.textBeforeCursor)
    if (match === null) {
      if (linkCompleterOpenRef.current) {
        closeLinkCompleter()
      }
      return
    }

    const query = match[1] ?? ''
    linkTriggerInfoRef.current = {
      query,
      textBeforeLength: cursorCtx.textBeforeCursor.length,
    }
    setLinkQuery(query)
    setLinkAnchorRect(getCaretViewportRect(containerRef.current))
    setLinkCompleterOpen(true)
    setLinkLoading(true)

    const reqId = (linkSearchReqSeqRef.current += 1)
    void searchFn(query)
      .then((items) => {
        if (linkSearchReqSeqRef.current !== reqId) return
        setLinkItems(items)
        setLinkLoading(false)
      })
      .catch(() => {
        if (linkSearchReqSeqRef.current !== reqId) return
        setLinkItems([])
        setLinkLoading(false)
      })
  }, [closeLinkCompleter])

  const hasOpenInnerOverlay = useCallback((target: EventTarget | null): boolean => {
    if (linkCompleterOpenRef.current) return true
    const container = containerRef.current
    if (
      container !== null &&
      container.querySelector('.helmx-popover-content, [data-notes-link-completer="true"]') !== null
    ) {
      return true
    }
    if (typeof Element !== 'undefined' && target instanceof Element) {
      if (
        target.closest(
          '.helmx-popover-content, [role="dialog"], [role="listbox"], [role="menu"]',
        ) !== null
      ) {
        return true
      }
    }
    return false
  }, [])

  const handleEscapeDismissOrComplete = useCallback(
    (event: {
      defaultPrevented: boolean
      key: string
      metaKey: boolean
      ctrlKey: boolean
      altKey: boolean
      shiftKey: boolean
      repeat?: boolean
      isComposing?: boolean
      keyCode?: number
      target: EventTarget | null
      preventDefault: () => void
      stopPropagation: () => void
    }): boolean => {
      if (event.defaultPrevented || !isPlainEscapeKey(event)) return false
      if (hasOpenInnerOverlay(event.target)) return false
      if (rewriteOpenRef.current) {
        event.preventDefault()
        event.stopPropagation()
        handleDiscardRewrite()
        return true
      }
      if (onCompleteEditRef.current !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        onCompleteEditRef.current()
        return true
      }
      return false
    },
    [handleDiscardRewrite, hasOpenInnerOverlay],
  )

  const handleEditorKeyDown = useCallback((event: KeyboardEvent): boolean | void => {
    if (event.defaultPrevented) return
    if (
      linkCompleterOpenRef.current &&
      (event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Enter' ||
        event.key === 'Escape')
    ) {
      return true
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'r'
    ) {
      if (openRewriteForCurrentSelection()) {
        event.preventDefault()
        event.stopPropagation()
        return true
      }
    }
    if (isModEnterKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      onCompleteEditRef.current?.()
      return true
    }
    if (handleEscapeDismissOrComplete(event)) {
      return true
    }
  }, [handleEscapeDismissOrComplete, openRewriteForCurrentSelection])

  const handleTitleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (event.defaultPrevented) return
      const native = event.nativeEvent
      if (native.isComposing || event.keyCode === 229) return
      if (isModEnterKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        onCompleteEditRef.current?.()
        return
      }
      if (
        handleEscapeDismissOrComplete({
          defaultPrevented: event.defaultPrevented,
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          repeat: event.repeat,
          isComposing: native.isComposing,
          keyCode: event.keyCode,
          target: event.target,
          preventDefault: () => event.preventDefault(),
          stopPropagation: () => {
            event.stopPropagation()
            native.stopPropagation()
          },
        })
      ) {
        return
      }
      if (
        event.key === 'Enter' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        event.preventDefault()
        editorRef.current?.focus('start')
        return
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 's'
      ) {
        event.preventDefault()
        event.stopPropagation()
        triggerSaveShortcut()
      }
    },
    [handleEscapeDismissOrComplete, triggerSaveShortcut],
  )

  const handleContainerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented) return
      const native = event.nativeEvent
      if (native.isComposing || event.keyCode === 229) return
      if (isModEnterKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        onCompleteEditRef.current?.()
        return
      }
      handleEscapeDismissOrComplete({
        defaultPrevented: event.defaultPrevented,
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        isComposing: native.isComposing,
        keyCode: event.keyCode,
        target: event.target,
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => {
          event.stopPropagation()
          native.stopPropagation()
        },
      })
    },
    [handleEscapeDismissOrComplete],
  )

  const handleEditorLinkClick = useCallback((href: string, nativeEvent: globalThis.MouseEvent): void => {
    onLinkClickRef.current?.(href, nativeEvent as unknown as MouseEvent<HTMLAnchorElement>)
  }, [])

  const insertUploadedAsset = useCallback((uploaded: UploadedVaultAsset, originalName: string): void => {
    const href = uploaded.relativePath ?? uploaded.path
    const label = originalName.trim() !== '' ? originalName.trim() : uploaded.name
    const isSafeInlineImage = uploaded.inlineSafe && uploaded.mime.startsWith('image/')
    const markdownSnippet =
      uploaded.markdownLink ?? (isSafeInlineImage ? `![${label}](${href})` : `[${label}](${href})`)

    if (modeRef.current === 'source') {
      if (editorRef.current !== null) {
        editorRef.current.insertText(markdownSnippet)
        return
      }
      const currentText = draftContentRef.current
      const sep = currentText === '' || currentText.endsWith('\n') ? '' : '\n'
      const nextFull = `${currentText}${sep}${markdownSnippet}`
      draftContentRef.current = nextFull
      onDraftChangeRef.current(nextFull)
      return
    }

    // In WYSIWYG mode, update the Markdown body segment so `<MarkdownEditor>` parses real
    // ProseMirror image/link nodes and triggers `resolveImageSrc` without escaping brackets.
    const latest = splitNoteSegments(draftContentRef.current)
    const separator = latest.body === '' || latest.body.endsWith('\n') ? '' : '\n\n'
    const nextBody = `${latest.body}${separator}${markdownSnippet}`
    const nextFull = joinNoteSegments({
      bom: latest.bom,
      eol: latest.eol,
      frontmatterPrefix: latest.frontmatterPrefix,
      body: nextBody,
      rawRecordSuffix: latest.rawRecordSuffix,
    })
    draftContentRef.current = nextFull
    onDraftChangeRef.current(nextFull)
  }, [])

  const handleUploadFiles = useCallback(
    async (files: File[]): Promise<void> => {
      const uploader = onUploadAssetRef.current
      if (uploader === undefined || files.length === 0) return
      setUploadingCount((c) => c + files.length)
      try {
        for (const file of files) {
          try {
            const uploaded = await uploader(file)
            insertUploadedAsset(uploaded, file.name || uploaded.name)
          } catch {
            // Caller notifies via ctx.notify; never insert broken links on upload failure.
          } finally {
            setUploadingCount((c) => Math.max(0, c - 1))
          }
        }
      } catch {
        setUploadingCount(0)
      }
    },
    [insertUploadedAsset],
  )

  const editableAttachmentLinks = useMemo(
    () =>
      notePath !== undefined && notePath !== '' && !segments.hasUnclosedFrontmatter
        ? extractNoteAssetLinks(notePath, segments.body)
        : [],
    [notePath, segments.hasUnclosedFrontmatter, segments.body],
  )

  const handleRemoveAttachment = useCallback(
    (assetPath: string): void => {
      if (notePath === undefined || notePath === '') return
      const latest = splitNoteSegments(draftContentRef.current)
      if (latest.hasUnclosedFrontmatter) return
      const stripped = removeAssetReferencesFromMarkdown(notePath, latest.body, assetPath)
      if (stripped.removedCount === 0) return

      onStageRemoveAssetRef.current?.(assetPath)
      if (modeRef.current === 'wysiwyg') {
        if (editorRef.current !== null) {
          editorRef.current.applyMarkdownEdit(stripped.markdown)
          return
        }
        const nextFull = joinNoteSegments({
          bom: latest.bom,
          eol: latest.eol,
          frontmatterPrefix: latest.frontmatterPrefix,
          body: stripped.markdown,
          rawRecordSuffix: latest.rawRecordSuffix,
        })
        draftContentRef.current = nextFull
        onDraftChangeRef.current(nextFull)
        return
      }

      const nextFull = joinNoteSegments({
        bom: latest.bom,
        eol: latest.eol,
        frontmatterPrefix: latest.frontmatterPrefix,
        body: stripped.markdown,
        rawRecordSuffix: latest.rawRecordSuffix,
      })
      draftContentRef.current = nextFull
      if (editorRef.current !== null) {
        editorRef.current.applyMarkdownEdit(nextFull)
      } else {
        onDraftChangeRef.current(nextFull)
      }
    },
    [notePath],
  )

  const uploading = uploadingCount > 0
  const fallbackReadOnlyTitle = noteTitle ?? notePath ?? ''
  const showFallbackReadOnlyTitle =
    mode === 'wysiwyg' &&
    !segments.hasFrontmatterTitle &&
    !startsWithMarkdownH1(segments.body) &&
    fallbackReadOnlyTitle !== ''

  const warningSlot = unclosedWarning ? (
    <Callout tone="warn" title={t(NOTES_EDITOR_COPY.unclosedFrontmatterTitle)}>
      <div>{t(NOTES_EDITOR_COPY.unclosedFrontmatterBody)}</div>
    </Callout>
  ) : undefined

  const headerSlot =
    mode === 'wysiwyg' ? (
      segments.hasFrontmatterTitle ? (
        <div className="notes-wysiwyg-title-row">
          <input
            ref={titleInputRef}
            type="text"
            className="notes-wysiwyg-title-input"
            value={segments.frontmatterTitle ?? ''}
            placeholder={t(NOTES_EDITOR_COPY.titlePlaceholder)}
            aria-label={t(NOTES_EDITOR_COPY.titleLabel)}
            onChange={handleTitleChange}
            onKeyDown={handleTitleKeyDown}
          />
        </div>
      ) : showFallbackReadOnlyTitle ? (
        <div className="notes-wysiwyg-fallback-title" title={fallbackReadOnlyTitle}>
          {fallbackReadOnlyTitle}
        </div>
      ) : undefined
    ) : undefined

  const rawRecordSection =
    mode === 'wysiwyg' && segments.rawRecord !== undefined && segments.rawRecord !== '' ? (
      <div className="notes-wysiwyg-raw-record">
        <div className="notes-wysiwyg-raw-head">
          <button
            type="button"
            className="notes-wysiwyg-raw-toggle"
            aria-expanded={rawOpen}
            onClick={() => setRawOpen((open) => !open)}
          >
            <HelmxIcon name={rawOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>{t(NOTES_EDITOR_COPY.rawRecordHeading)}</span>
          </button>
          <span className="notes-wysiwyg-raw-note">{t(NOTES_EDITOR_COPY.rawRecordReadOnly)}</span>
        </div>
        {rawOpen ? (
          <div className="notes-wysiwyg-raw-body">
            <MarkdownView
              text={segments.rawRecord}
              className="notes-wysiwyg-raw-markdown"
              onLinkClick={onLinkClick}
              resolveImage={resolveImageSrc}
            />
          </div>
        ) : null}
      </div>
    ) : null

  const editableAttachmentsSection =
    editableAttachmentLinks.length > 0 ? (
      <NoteAttachmentsStrip
        mode="edit"
        locale={locale}
        className="notes-wysiwyg-attachments"
        items={editableAttachmentLinks}
        onRemove={handleRemoveAttachment}
      />
    ) : null

  const rewriteCardSection =
    rewriteOpen ? (
      <SelectionRewriteCard
        open={rewriteOpen}
        originalText={rewriteOriginalText}
        proposedText={rewriteProposedText}
        loading={rewriteLoading}
        error={rewriteError}
        instruction={rewriteInstruction}
        onInstructionChange={setRewriteInstruction}
        onRunPreset={handleRunRewrite}
        onAccept={handleAcceptRewrite}
        onDiscard={handleDiscardRewrite}
        locale={locale}
      />
    ) : null

  const belowEditorSlot =
    rewriteCardSection !== null || rawRecordSection !== null || editableAttachmentsSection !== null ? (
      <>
        {rewriteCardSection}
        {rawRecordSection}
        {editableAttachmentsSection}
      </>
    ) : undefined

  const showRewriteTrigger =
    onRewriteSelection !== undefined && hasEditorSelection && !rewriteOpen

  const footerSlot =
    uploading || showRewriteTrigger ? (
      <div className="notes-wysiwyg-status">
        {showRewriteTrigger ? (
          <Button
            variant="ghost"
            size="xs"
            icon="sparkles"
            title={resolveLocalizedText(NOTES_COPY.rewriteSelectionTitle, locale)}
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              openRewriteForCurrentSelection()
            }}
          >
            {resolveLocalizedText(NOTES_COPY.rewriteSelection, locale)}
          </Button>
        ) : null}
        {uploading ? (
          <span className="notes-wysiwyg-uploading">{t(NOTES_EDITOR_COPY.uploadingAttachment)}</span>
        ) : null}
      </div>
    ) : undefined

  return (
    <UiLocaleProvider locale={locale}>
      <div ref={containerRef} className="notes-wysiwyg-container" onKeyDown={handleContainerKeyDown}>
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          className="notes-wysiwyg-root"
          value={mode === 'wysiwyg' ? segments.body : draftContent}
          onChange={handleEditorChange}
          mode={mode}
          onModeChange={handleModeChange}
          forceSourceFallback={unclosedWarning}
          warningSlot={warningSlot}
          headerSlot={headerSlot}
          belowEditorSlot={belowEditorSlot}
          footerSlot={footerSlot}
          onSave={triggerSaveShortcut}
          onEditorKeyDown={handleEditorKeyDown}
          onCursorContextChange={handleCursorContextChange}
          onLinkClick={onLinkClick !== undefined ? handleEditorLinkClick : undefined}
          resolveImageSrc={resolveImageSrc}
          onUploadFiles={onUploadAsset !== undefined ? handleUploadFiles : undefined}
          uploading={uploading}
          loader={loader}
        />
        <NoteLinkCompleter
          open={linkCompleterOpen}
          query={linkQuery}
          items={linkItems}
          loading={linkLoading}
          locale={locale}
          currentVaultId={vaultId}
          anchorRect={linkAnchorRect}
          onPick={handlePickNoteLink}
          onClose={closeLinkCompleter}
        />
      </div>
    </UiLocaleProvider>
  )
}
