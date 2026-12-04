/**
 * Thin Notes domain wrapper around `@helmx/ui` `<MarkdownEditor variant="document" />` for `builtin:notes`.
 *
 * - Preserves YAML frontmatter (comments, custom fields, BOM, CRLF/LF) and trailing
 *   `### 原始记录` verbatim via lossless 3-segment splitting (`note-segments.ts`);
 * - Renders frameless inline frontmatter title input or quiet fallback title (`headerSlot`),
 *   collapsible read-only `### 原始记录` `MarkdownView` (`belowEditorSlot`), unclosed-YAML
 *   Source-mode lock (`forceSourceFallback` + `warningSlot`), and transient upload status (`footerSlot`);
 * - Wires Vault asset uploads (`onUploadFiles` -> `POST /assets`), authenticated image
 *   previews (`resolveImageSrc`), `Mod+Click` note links (`onLinkClick`), `Cmd/Ctrl+S`
 *   (`onSave`), and `<Activity>` keep-alive teardown (`registerEditorCleanup`).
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
  Callout,
  HelmxIcon,
  MarkdownEditor,
  UiLocaleProvider,
  resolveLocalizedText,
  type MarkdownEditorHandle,
  type MarkdownEditorLoader,
  type MarkdownEditorMode,
  type MarkdownEditorResolvedImage,
} from '@helmx/ui'
import { MarkdownView, usePluginLocale } from '@helmx/plugin-client'
import { NOTES_EDITOR_COPY } from './editor-copy.ts'
import {
  extractNoteAssetLinks,
  removeAssetReferencesFromMarkdown,
  type UploadedVaultAsset,
} from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { startsWithMarkdownH1 } from './models.ts'
import {
  joinNoteSegments,
  splitNoteSegments,
  updateFrontmatterTitle,
} from './note-segments.ts'
import { isModEnterKey } from './shortcuts.ts'

export type NoteEditorMode = MarkdownEditorMode

export interface NoteWysiwygEditorProps {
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
  /**
   * Optional screen-level teardown hook for React `<Activity>` keep-alive:
   * when provided, hiding the editor via `<Activity mode="hidden">` preserves
   * the live Milkdown instance & Undo/Redo history while the parent guarantees
   * `destroy()` on tab close, edit exit, eviction, or screen unmount.
   */
  registerEditorCleanup?: (cleanup: (() => void) | null) => void
  loader?: MarkdownEditorLoader
}

export function NoteWysiwygEditor({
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
  registerEditorCleanup,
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

  const handleEditorKeyDown = useCallback((event: KeyboardEvent): boolean | void => {
    if (isModEnterKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      onCompleteEditRef.current?.()
      return true
    }
  }, [])

  const handleTitleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      const native = event.nativeEvent
      if (native.isComposing || event.keyCode === 229) return
      if (isModEnterKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        onCompleteEditRef.current?.()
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
    [triggerSaveShortcut],
  )

  const handleContainerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    const native = event.nativeEvent
    if (native.isComposing || event.keyCode === 229) return
    if (isModEnterKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      onCompleteEditRef.current?.()
    }
  }, [])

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

  const belowEditorSlot =
    rawRecordSection !== null || editableAttachmentsSection !== null ? (
      <>
        {rawRecordSection}
        {editableAttachmentsSection}
      </>
    ) : undefined

  const footerSlot = uploading ? (
    <div className="notes-wysiwyg-status">
      <span className="notes-wysiwyg-uploading">{t(NOTES_EDITOR_COPY.uploadingAttachment)}</span>
    </div>
  ) : undefined

  return (
    <UiLocaleProvider locale={locale}>
      <div className="notes-wysiwyg-container" onKeyDown={handleContainerKeyDown}>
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
          onLinkClick={onLinkClick !== undefined ? handleEditorLinkClick : undefined}
          resolveImageSrc={resolveImageSrc}
          onUploadFiles={onUploadAsset !== undefined ? handleUploadFiles : undefined}
          uploading={uploading}
          registerEditorCleanup={registerEditorCleanup}
          loader={loader}
        />
      </div>
    </UiLocaleProvider>
  )
}
