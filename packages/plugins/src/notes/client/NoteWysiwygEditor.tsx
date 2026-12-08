/**
 * Thin Notes domain wrapper around `@helmx/ui` `<MarkdownEditor variant="document" />` for `builtin:notes`.
 * Preserves lossless 3-segment splitting (frontmatter + body + read-only `### 原始记录`),
 * `[[` standard Markdown link completion, asset drag/paste upload, and transient AI selection rewrite.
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
import { NOTES_COPY, NOTES_EDITOR_COPY } from './copy.ts'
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
import { SelectionRewriteCard, type SelectionRewritePresetId } from './SelectionRewriteCard.tsx'
import { NOTES_DEFAULT_VAULT_ID, buildClientNoteMarkdownLink, startsWithMarkdownH1 } from './models.ts'
import { joinNoteSegments, splitNoteSegments, updateFrontmatterTitle } from './note-segments.ts'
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
    approxEndOffset !== undefined ? Math.min(haystack.length, Math.max(0, approxEndOffset)) : haystack.length
  const idx = haystack.lastIndexOf(needle, searchFrom)
  const hit = idx !== -1 ? idx : haystack.lastIndexOf(needle)
  return hit === -1 ? null : `${haystack.slice(0, hit)}${replacement}${haystack.slice(hit + needle.length)}`
}

function getCaretViewportRect(container: HTMLElement | null): NoteLinkCompleterAnchorRect | null {
  if (typeof window === 'undefined') return null
  const selection = window.getSelection?.()
  if (selection && selection.rangeCount > 0) {
    const rect = selection.getRangeAt(0).getBoundingClientRect?.()
    if (rect && (rect.top !== 0 || rect.left !== 0 || rect.height !== 0)) {
      return { top: rect.bottom + 6, left: rect.left, width: rect.width, height: rect.height }
    }
  }
  const box = container?.getBoundingClientRect?.()
  return box && (box.top !== 0 || box.left !== 0) ? { top: box.top + 56, left: box.left + 24 } : null
}

function readSelectedEditorText(container: HTMLElement | null): {
  text: string
  sourceStart: number | null
  sourceEnd: number | null
} {
  const ta = container?.querySelector('textarea')
  if (ta && ta.selectionEnd > ta.selectionStart) {
    return { text: ta.value.slice(ta.selectionStart, ta.selectionEnd), sourceStart: ta.selectionStart, sourceEnd: ta.selectionEnd }
  }
  if (typeof window !== 'undefined') {
    const sel = window.getSelection?.()
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0)
      if (container === null || container.contains(range.commonAncestorContainer)) {
        const text = sel.toString()
        if (text.trim() !== '') return { text, sourceStart: null, sourceEnd: null }
      }
    }
  }
  return { text: '', sourceStart: null, sourceEnd: null }
}

function toEscapeEventLike(event: ReactKeyboardEvent<HTMLElement>) {
  const native = event.nativeEvent
  return {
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
  }
}

export function NoteWysiwygEditor(props: NoteWysiwygEditorProps): ReactNode {
  const {
    vaultId = NOTES_DEFAULT_VAULT_ID,
    notePath,
    noteTitle,
    originalContent,
    draftContent,
    reloadSeq = 0,
    onLinkClick,
    resolveImageSrc,
    onUploadAsset,
    onRewriteSelection,
    loader,
  } = props

  const locale = usePluginLocale()
  const t = useCallback(
    (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale),
    [locale],
  )

  const segments = useMemo(() => splitNoteSegments(draftContent), [draftContent])
  const [mode, setMode] = useState<NoteEditorMode>(() =>
    splitNoteSegments(draftContent).hasUnclosedFrontmatter ? 'source' : 'wysiwyg',
  )
  const [unclosedWarning, setUnclosedWarning] = useState<boolean>(
    () => splitNoteSegments(draftContent).hasUnclosedFrontmatter,
  )
  const [rawOpen, setRawOpen] = useState(false)
  const [uploadingCount, setUploadingCount] = useState(0)

  const [linkState, setLinkState] = useState<{
    open: boolean
    query: string
    items: NoteLinkCompleterItem[]
    loading: boolean
    anchorRect: NoteLinkCompleterAnchorRect | null
  }>({ open: false, query: '', items: [], loading: false, anchorRect: null })
  const linkSearchReqSeqRef = useRef(0)
  const linkTriggerInfoRef = useRef<{ query: string; textBeforeLength: number } | null>(null)

  const [hasEditorSelection, setHasEditorSelection] = useState(false)
  const [rewriteState, setRewriteState] = useState<{
    open: boolean
    originalText: string
    proposedText: string | null
    loading: boolean
    error: string | null
    instruction: string
  }>({ open: false, originalText: '', proposedText: null, loading: false, error: null, instruction: '' })
  const rewriteSelectionRangeRef = useRef<{ sourceStart: number | null; sourceEnd: number | null }>({
    sourceStart: null,
    sourceEnd: null,
  })
  const rewriteReqSeqRef = useRef(0)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MarkdownEditorHandle | null>(null)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const didAutoFocusRef = useRef(false)
  const originalTrailingNewlineRef = useRef(splitNoteSegments(originalContent).body.endsWith('\n'))
  const prevReloadSeqRef = useRef(reloadSeq)
  const prevNotePathRef = useRef(notePath)

  const latestRef = useRef({
    props,
    vaultId,
    segments,
    draftContent,
    mode,
    linkOpen: linkState.open,
    rewriteOpen: rewriteState.open,
  })
  latestRef.current = {
    props,
    vaultId,
    segments,
    draftContent,
    mode,
    linkOpen: linkState.open,
    rewriteOpen: rewriteState.open,
  }

  const commitFullDraft = useCallback((nextFull: string): void => {
    latestRef.current.draftContent = nextFull
    latestRef.current.props.onDraftChange(nextFull)
  }, [])

  useEffect(() => {
    if (reloadSeq === prevReloadSeqRef.current && notePath === prevNotePathRef.current) return
    prevReloadSeqRef.current = reloadSeq
    prevNotePathRef.current = notePath
    originalTrailingNewlineRef.current = splitNoteSegments(originalContent).body.endsWith('\n')
    setRawOpen(false)
    const nextUnclosed = splitNoteSegments(draftContent).hasUnclosedFrontmatter
    setUnclosedWarning(nextUnclosed)
    if (nextUnclosed) setMode('source')
  }, [reloadSeq, notePath, originalContent, draftContent])

  useEffect(() => {
    if (didAutoFocusRef.current) return
    const target = latestRef.current.props.initialFocus
    if (!target) return
    didAutoFocusRef.current = true
    if (target === 'title' && titleInputRef.current !== null) titleInputRef.current.focus()
    else editorRef.current?.focus('start')
  }, [])

  useEffect(() => {
    if (unclosedWarning && !segments.hasUnclosedFrontmatter) setUnclosedWarning(false)
    if (mode === 'wysiwyg' && segments.hasUnclosedFrontmatter) {
      setUnclosedWarning(true)
      setMode('source')
    }
  }, [mode, unclosedWarning, segments.hasUnclosedFrontmatter])

  const handleModeChange = useCallback((nextMode: NoteEditorMode): void => {
    if (nextMode === 'wysiwyg') {
      if (splitNoteSegments(latestRef.current.draftContent).hasUnclosedFrontmatter) {
        setUnclosedWarning(true)
        return
      }
      setUnclosedWarning(false)
    }
    setMode(nextMode)
  }, [])

  const handleEditorChange = useCallback(
    (nextValue: string): void => {
      if (latestRef.current.mode === 'source') {
        commitFullDraft(nextValue)
        return
      }
      const segs = latestRef.current.segments
      const normalizedBody =
        segs.rawRecordSuffix === '' && !originalTrailingNewlineRef.current && nextValue.endsWith('\n')
          ? nextValue.slice(0, -1)
          : nextValue
      commitFullDraft(joinNoteSegments({ ...segs, body: normalizedBody }))
    },
    [commitFullDraft],
  )

  const handleTitleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>): void => {
      const segs = latestRef.current.segments
      commitFullDraft(
        joinNoteSegments({ ...segs, frontmatterPrefix: updateFrontmatterTitle(segs.frontmatterPrefix, event.target.value) }),
      )
    },
    [commitFullDraft],
  )

  const triggerSaveShortcut = useCallback((): void => {
    if (latestRef.current.props.isDirty) latestRef.current.props.onSave()
  }, [])

  const closeLinkCompleter = useCallback((): void => {
    linkSearchReqSeqRef.current += 1
    linkTriggerInfoRef.current = null
    setLinkState((s) => ({ ...s, open: false, loading: false }))
  }, [])

  const openRewriteForCurrentSelection = useCallback((): boolean => {
    if (latestRef.current.props.onRewriteSelection === undefined) return false
    const captured = readSelectedEditorText(containerRef.current)
    if (captured.text.trim() === '') return false
    rewriteReqSeqRef.current += 1
    rewriteSelectionRangeRef.current = { sourceStart: captured.sourceStart, sourceEnd: captured.sourceEnd }
    setRewriteState({ open: true, originalText: captured.text, proposedText: null, loading: false, error: null, instruction: '' })
    return true
  }, [])

  const handleRunRewrite = useCallback(
    (presetOrInstruction: SelectionRewritePresetId | string): void => {
      const runner = latestRef.current.props.onRewriteSelection
      if (runner === undefined || rewriteState.originalText.trim() === '') return
      const reqId = (rewriteReqSeqRef.current += 1)
      setRewriteState((s) => ({ ...s, loading: true, error: null }))
      const request: NoteRewriteRequest = REWRITE_PRESET_IDS.has(presetOrInstruction)
        ? { text: rewriteState.originalText, preset: presetOrInstruction as SelectionRewritePresetId }
        : { text: rewriteState.originalText, instruction: presetOrInstruction }
      void runner(request)
        .then((proposed) => {
          if (rewriteReqSeqRef.current === reqId) setRewriteState((s) => ({ ...s, proposedText: proposed, loading: false }))
        })
        .catch((err: unknown) => {
          if (rewriteReqSeqRef.current === reqId) {
            setRewriteState((s) => ({ ...s, error: err instanceof Error ? err.message : String(err), loading: false }))
          }
        })
    },
    [rewriteState.originalText],
  )

  const handleDiscardRewrite = useCallback((): void => {
    rewriteReqSeqRef.current += 1
    setRewriteState((s) => ({ ...s, open: false, loading: false, error: null, proposedText: null }))
  }, [])

  const handleAcceptRewrite = useCallback(
    (proposedText: string): void => {
      const original = rewriteState.originalText
      const { sourceStart, sourceEnd } = rewriteSelectionRangeRef.current
      setRewriteState((s) => ({ ...s, open: false, loading: false, error: null, proposedText: null }))

      if (latestRef.current.mode === 'source') {
        const current = latestRef.current.draftContent
        const nextFull =
          sourceStart !== null &&
          sourceEnd !== null &&
          sourceStart >= 0 &&
          sourceEnd <= current.length &&
          current.slice(sourceStart, sourceEnd) === original
            ? `${current.slice(0, sourceStart)}${proposedText}${current.slice(sourceEnd)}`
            : replaceLastOccurrenceBeforeOffset(current, original, proposedText)
        if (nextFull !== null) {
          if (editorRef.current !== null) editorRef.current.applyMarkdownEdit(nextFull)
          else commitFullDraft(nextFull)
        }
        return
      }

      const segs = splitNoteSegments(latestRef.current.draftContent)
      const replacedBody = replaceLastOccurrenceBeforeOffset(segs.body, original, proposedText)
      if (replacedBody !== null && editorRef.current !== null) editorRef.current.applyMarkdownEdit(replacedBody)
      else if (editorRef.current !== null) editorRef.current.insertText(proposedText)
      else if (replacedBody !== null) commitFullDraft(joinNoteSegments({ ...segs, body: replacedBody }))
    },
    [commitFullDraft, rewriteState.originalText],
  )

  const handlePickNoteLink = useCallback(
    (item: NoteLinkCompleterItem): void => {
      const trigger = linkTriggerInfoRef.current
      closeLinkCompleter()
      if (trigger === null) return

      const mdLink = buildClientNoteMarkdownLink(
        latestRef.current.vaultId,
        latestRef.current.props.notePath ?? '',
        item.vault,
        item.path,
        item.title,
      )
      const rawTriggerToken = `[[${trigger.query}`

      if (latestRef.current.mode === 'source') {
        if (editorRef.current !== null) {
          editorRef.current.replaceBeforeCursor(rawTriggerToken.length, mdLink)
          return
        }
        const nextFull = replaceLastOccurrenceBeforeOffset(
          latestRef.current.draftContent,
          rawTriggerToken,
          mdLink,
          trigger.textBeforeLength,
        )
        if (nextFull !== null) commitFullDraft(nextFull)
        return
      }

      const segs = splitNoteSegments(latestRef.current.draftContent)
      const nextBody = replaceLastOccurrenceBeforeOffset(segs.body, rawTriggerToken, mdLink, trigger.textBeforeLength)
      if (nextBody !== null && editorRef.current !== null) editorRef.current.applyMarkdownEdit(nextBody)
      else if (editorRef.current !== null) editorRef.current.replaceBeforeCursor(rawTriggerToken.length, mdLink)
      else if (nextBody !== null) commitFullDraft(joinNoteSegments({ ...segs, body: nextBody }))
    },
    [closeLinkCompleter, commitFullDraft],
  )

  const handleCursorContextChange = useCallback(
    (cursorCtx: MarkdownEditorCursorContext): void => {
      setHasEditorSelection(cursorCtx.hasSelection === true)
      const searchFn = latestRef.current.props.onSearchNotes
      if (searchFn === undefined || cursorCtx.inStructuredBlock) {
        if (latestRef.current.linkOpen) closeLinkCompleter()
        return
      }
      const match = DOUBLE_BRACKET_TRIGGER_RE.exec(cursorCtx.textBeforeCursor)
      if (match === null) {
        if (latestRef.current.linkOpen) closeLinkCompleter()
        return
      }
      const query = match[1] ?? ''
      linkTriggerInfoRef.current = { query, textBeforeLength: cursorCtx.textBeforeCursor.length }
      setLinkState((s) => ({
        ...s,
        open: true,
        query,
        loading: true,
        anchorRect: getCaretViewportRect(containerRef.current),
      }))
      const reqId = (linkSearchReqSeqRef.current += 1)
      void searchFn(query)
        .then((items) => {
          if (linkSearchReqSeqRef.current === reqId) setLinkState((s) => ({ ...s, items, loading: false }))
        })
        .catch(() => {
          if (linkSearchReqSeqRef.current === reqId) setLinkState((s) => ({ ...s, items: [], loading: false }))
        })
    },
    [closeLinkCompleter],
  )

  const hasOpenInnerOverlay = useCallback((target: EventTarget | null): boolean => {
    if (latestRef.current.linkOpen) return true
    if (containerRef.current?.querySelector('.helmx-popover-content, [data-notes-link-completer="true"]') !== null) {
      return true
    }
    return (
      typeof Element !== 'undefined' &&
      target instanceof Element &&
      target.closest('.helmx-popover-content, [role="dialog"], [role="listbox"], [role="menu"]') !== null
    )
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
      if (event.defaultPrevented || !isPlainEscapeKey(event) || hasOpenInnerOverlay(event.target)) return false
      if (latestRef.current.rewriteOpen) {
        event.preventDefault()
        event.stopPropagation()
        handleDiscardRewrite()
        return true
      }
      if (latestRef.current.props.onCompleteEdit !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        latestRef.current.props.onCompleteEdit()
        return true
      }
      return false
    },
    [handleDiscardRewrite, hasOpenInnerOverlay],
  )

  const handleEditorKeyDown = useCallback(
    (event: KeyboardEvent): boolean | void => {
      if (event.defaultPrevented) return
      if (
        latestRef.current.linkOpen &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === 'Escape')
      ) {
        return true
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'r') {
        if (openRewriteForCurrentSelection()) {
          event.preventDefault()
          event.stopPropagation()
          return true
        }
      }
      if (isModEnterKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        latestRef.current.props.onCompleteEdit?.()
        return true
      }
      if (handleEscapeDismissOrComplete(event)) return true
    },
    [handleEscapeDismissOrComplete, openRewriteForCurrentSelection],
  )

  const handleTitleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (isModEnterKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        latestRef.current.props.onCompleteEdit?.()
        return
      }
      if (handleEscapeDismissOrComplete(toEscapeEventLike(event))) return
      if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        event.preventDefault()
        editorRef.current?.focus('start')
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        event.stopPropagation()
        triggerSaveShortcut()
      }
    },
    [handleEscapeDismissOrComplete, triggerSaveShortcut],
  )

  const handleContainerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (isModEnterKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        latestRef.current.props.onCompleteEdit?.()
        return
      }
      handleEscapeDismissOrComplete(toEscapeEventLike(event))
    },
    [handleEscapeDismissOrComplete],
  )

  const handleEditorLinkClick = useCallback((href: string, nativeEvent: globalThis.MouseEvent): void => {
    latestRef.current.props.onLinkClick?.(href, nativeEvent as unknown as MouseEvent<HTMLAnchorElement>)
  }, [])

  const insertUploadedAsset = useCallback(
    (uploaded: UploadedVaultAsset, originalName: string): void => {
      const href = uploaded.relativePath ?? uploaded.path
      const label = originalName.trim() || uploaded.name
      const isSafeInlineImage = uploaded.inlineSafe && uploaded.mime.startsWith('image/')
      const markdownSnippet = uploaded.markdownLink ?? `${isSafeInlineImage ? '!' : ''}[${label}](${href})`

      if (latestRef.current.mode === 'source') {
        if (editorRef.current !== null) {
          editorRef.current.insertText(markdownSnippet)
          return
        }
        const cur = latestRef.current.draftContent
        commitFullDraft(`${cur}${cur === '' || cur.endsWith('\n') ? '' : '\n'}${markdownSnippet}`)
        return
      }
      const segs = splitNoteSegments(latestRef.current.draftContent)
      const sep = segs.body === '' || segs.body.endsWith('\n') ? '' : '\n\n'
      commitFullDraft(joinNoteSegments({ ...segs, body: `${segs.body}${sep}${markdownSnippet}` }))
    },
    [commitFullDraft],
  )

  const handleUploadFiles = useCallback(
    async (files: File[]): Promise<void> => {
      const uploader = latestRef.current.props.onUploadAsset
      if (uploader === undefined || files.length === 0) return
      setUploadingCount((c) => c + files.length)
      try {
        for (const file of files) {
          try {
            const uploaded = await uploader(file)
            insertUploadedAsset(uploaded, file.name || uploaded.name)
          } catch {
            // Caller notifies via ctx.notify.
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
    () => (notePath && !segments.hasUnclosedFrontmatter ? extractNoteAssetLinks(notePath, segments.body) : []),
    [notePath, segments.hasUnclosedFrontmatter, segments.body],
  )

  const handleRemoveAttachment = useCallback(
    (assetPath: string): void => {
      if (!notePath) return
      const segs = splitNoteSegments(latestRef.current.draftContent)
      if (segs.hasUnclosedFrontmatter) return
      const stripped = removeAssetReferencesFromMarkdown(notePath, segs.body, assetPath)
      if (stripped.removedCount === 0) return

      latestRef.current.props.onStageRemoveAsset?.(assetPath)
      const nextFull = joinNoteSegments({ ...segs, body: stripped.markdown })
      if (latestRef.current.mode === 'wysiwyg') {
        if (editorRef.current !== null) editorRef.current.applyMarkdownEdit(stripped.markdown)
        else commitFullDraft(nextFull)
        return
      }
      latestRef.current.draftContent = nextFull
      if (editorRef.current !== null) editorRef.current.applyMarkdownEdit(nextFull)
      else latestRef.current.props.onDraftChange(nextFull)
    },
    [commitFullDraft, notePath],
  )

  const uploading = uploadingCount > 0
  const fallbackReadOnlyTitle = noteTitle ?? notePath ?? ''
  const showFallbackReadOnlyTitle =
    mode === 'wysiwyg' && !segments.hasFrontmatterTitle && !startsWithMarkdownH1(segments.body) && fallbackReadOnlyTitle !== ''

  const headerSlot =
    mode === 'wysiwyg' ? (
      segments.hasFrontmatterTitle ? (
        <div className="notes-wysiwyg-title-row flex-row shrink-0">
          <input
            ref={titleInputRef}
            type="text"
            className="notes-wysiwyg-title-input w-full min-w-0"
            value={segments.frontmatterTitle ?? ''}
            placeholder={t(NOTES_EDITOR_COPY.titlePlaceholder)}
            aria-label={t(NOTES_EDITOR_COPY.titleLabel)}
            onChange={handleTitleChange}
            onKeyDown={handleTitleKeyDown}
          />
        </div>
      ) : showFallbackReadOnlyTitle ? (
        <div className="notes-wysiwyg-fallback-title truncate shrink-0" title={fallbackReadOnlyTitle}>
          {fallbackReadOnlyTitle}
        </div>
      ) : undefined
    ) : undefined

  const rawRecordSection =
    mode === 'wysiwyg' && segments.rawRecord ? (
      <div className="notes-wysiwyg-raw-record flex-col gap-2 divider-t shrink-0">
        <div className="notes-wysiwyg-raw-head flex-row-md flex-wrap">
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

  const rewriteCardSection = rewriteState.open ? (
    <SelectionRewriteCard
      open={rewriteState.open}
      originalText={rewriteState.originalText}
      proposedText={rewriteState.proposedText}
      loading={rewriteState.loading}
      error={rewriteState.error}
      instruction={rewriteState.instruction}
      onInstructionChange={(instruction) => setRewriteState((s) => ({ ...s, instruction }))}
      onRunPreset={handleRunRewrite}
      onAccept={handleAcceptRewrite}
      onDiscard={handleDiscardRewrite}
      locale={locale}
    />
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

  const showRewriteTrigger = onRewriteSelection !== undefined && hasEditorSelection && !rewriteState.open

  return (
    <UiLocaleProvider locale={locale}>
      <div ref={containerRef} className="notes-wysiwyg-container flex-col flex-1" onKeyDown={handleContainerKeyDown}>
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          className="notes-wysiwyg-root"
          value={mode === 'wysiwyg' ? segments.body : draftContent}
          onChange={handleEditorChange}
          mode={mode}
          onModeChange={handleModeChange}
          forceSourceFallback={unclosedWarning}
          warningSlot={
            unclosedWarning ? (
              <Callout tone="warn" title={t(NOTES_EDITOR_COPY.unclosedFrontmatterTitle)}>
                <div>{t(NOTES_EDITOR_COPY.unclosedFrontmatterBody)}</div>
              </Callout>
            ) : undefined
          }
          headerSlot={headerSlot}
          belowEditorSlot={
            rewriteCardSection || rawRecordSection || editableAttachmentsSection ? (
              <>
                {rewriteCardSection}
                {rawRecordSection}
                {editableAttachmentsSection}
              </>
            ) : undefined
          }
          footerSlot={
            uploading || showRewriteTrigger ? (
              <div className="notes-wysiwyg-status flex-row shrink-0">
                {showRewriteTrigger ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    icon="sparkles"
                    title={resolveLocalizedText(NOTES_COPY.rewriteSelectionTitle, locale)}
                    onPointerDown={(event) => event.preventDefault()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => openRewriteForCurrentSelection()}
                  >
                    {resolveLocalizedText(NOTES_COPY.rewriteSelection, locale)}
                  </Button>
                ) : null}
                {uploading ? (
                  <span className="notes-wysiwyg-uploading font-medium">{t(NOTES_EDITOR_COPY.uploadingAttachment)}</span>
                ) : null}
              </div>
            ) : undefined
          }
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
          open={linkState.open}
          query={linkState.query}
          items={linkState.items}
          loading={linkState.loading}
          locale={locale}
          currentVaultId={vaultId}
          anchorRect={linkState.anchorRect}
          onPick={handlePickNoteLink}
          onClose={closeLinkCompleter}
        />
      </div>
    </UiLocaleProvider>
  )
}
