/**
 * Thin Notes domain wrapper around `@helmx/ui` `<MarkdownEditor variant="document" allowSourceMode={false} />`
 * for `builtin:notes`: slim block toolbar plus the shared selection bar (inline formatting + Ask AI).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './editor.css'
import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode,
} from 'react'
import {
  MarkdownEditor, UiLocaleProvider, resolveLocalizedText,
  type MarkdownEditorCursorContext, type MarkdownEditorHandle, type MarkdownEditorLoader,
  type MarkdownEditorResolvedImage, type MarkdownEditorSlashCommand,
} from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { NOTES_COPY, NOTES_EDITOR_COPY } from './copy.ts'
import { extractNoteAssetReferences, removeAssetReferencesFromMarkdown, type UploadedVaultAsset } from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { NoteLinkCompleter, type NoteLinkCompleterAnchorRect, type NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import { NOTES_DEFAULT_VAULT_ID, getNoteBasenameTitle, buildClientNoteLinkHref, type NoteLinkTarget, type NoteReadResult } from './models.ts'
import { extractMarkdownHeadings, type MarkdownHeadingItem } from './toc.ts'
import { isPlainEscapeKey } from './shortcuts.ts'

export interface NoteWysiwygEditorProps {
  vaultId?: string
  notePath?: string
  sessionKey?: string
  noteTitle?: string
  draftTitle?: string
  titleError?: string
  renamingTitle?: boolean
  originalContent: string
  draftContent: string
  saving: boolean
  completing?: boolean
  isActiveTab?: boolean
  isDirty: boolean
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onTitleDraftChange?: (nextTitle: string) => void
  onCommitTitleRename?: (options?: { nextFocus?: 'title' | 'body' | null }) => Promise<string | null> | void
  onDraftChange: (nextFullContent: string) => void
  onComposingChange?: (composing: boolean) => void
  onSave: () => void
  onCompleteEdit?: () => void
  onAskSelection?: (selectionText: string) => void
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  resolveImageSrc?: (src: string, signal: AbortSignal) => Promise<MarkdownEditorResolvedImage | null>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  onStageRemoveAsset?: (assetPath: string) => void
  onSearchNotes?: (query: string) => Promise<NoteLinkCompleterItem[]>
  onReadLinkNote?: (target: NoteLinkTarget) => Promise<NoteReadResult>
  onBodyEditorReady?: (editor: MarkdownEditorHandle) => void
  onEditorHandleChange?: (editor: MarkdownEditorHandle | null) => void
  loader?: MarkdownEditorLoader
  /** Shown inside the editor while Milkdown hydrates so the paper keeps its body during read -> edit switches. */
  loadingContent?: ReactNode
}

const DOUBLE_BRACKET_TRIGGER_RE = /\[\[([^\[\]\n]*)$/

function getCaretViewportRect(container: HTMLElement | null): NoteLinkCompleterAnchorRect | null {
  if (typeof window === 'undefined') return null
  const selection = window.getSelection?.()
  if (selection && selection.rangeCount > 0) {
    const r = selection.getRangeAt(0).getBoundingClientRect?.()
    if (r && (r.top !== 0 || r.left !== 0 || r.height !== 0)) {
      return { top: r.top, left: r.left, bottom: r.bottom, right: r.right, width: r.width, height: r.height }
    }
  }
  const box = container?.getBoundingClientRect?.()
  return box && (box.top !== 0 || box.left !== 0)
    ? { top: box.top + 56, left: box.left + 24, bottom: box.top + 76, right: box.left + 25, width: 1, height: 20 }
    : null
}

function focusAtEnd(el: HTMLTextAreaElement): void {
  el.focus()
  const end = el.value.length
  try { el.setSelectionRange(end, end) } catch { /* non-interactive DOM */ }
}

interface EscapeEventLike {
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
}

function toEscapeEventLike(event: ReactKeyboardEvent<HTMLElement>): EscapeEventLike {
  return {
    defaultPrevented: event.defaultPrevented,
    key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey,
    repeat: event.repeat, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode, target: event.target,
    preventDefault: () => event.preventDefault(),
    stopPropagation: () => { event.stopPropagation(); event.nativeEvent.stopPropagation() },
  }
}

export function NoteWysiwygEditor(props: NoteWysiwygEditorProps): ReactNode {
  const {
    vaultId = NOTES_DEFAULT_VAULT_ID, notePath, sessionKey, noteTitle, draftTitle, titleError,
    renamingTitle = false, originalContent, draftContent, completing = false, isActiveTab = true,
    reloadSeq = 0, onAskSelection, onLinkClick, resolveImageSrc, onUploadAsset, loader, loadingContent,
  } = props

  const locale = usePluginLocale()
  const titleErrorId = useId()
  const t = useCallback(
    (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale),
    [locale],
  )

  const [uploadingCount, setUploadingCount] = useState(0)
  const [linkState, setLinkState] = useState<{
    mode: 'inline' | 'search' | null
    query: string
    items: NoteLinkCompleterItem[]
    sectionNote?: NoteLinkCompleterItem
    chooseNoteFirst?: boolean
    failed?: boolean
    loading: boolean
    anchorRect: NoteLinkCompleterAnchorRect | null
  }>({ mode: null, query: '', items: [], loading: false, anchorRect: null })
  const linkSearchReqSeqRef = useRef(0)
  const linkLookup = useRef<{
    notes?: { query: string; promise: Promise<NoteLinkCompleterItem[]> }
    sections?: { vault: string; path: string; promise: Promise<MarkdownHeadingItem[]> }
    selected?: { query: string; note: NoteLinkCompleterItem }
  }>({})
  const linkTriggerRef = useRef<string | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MarkdownEditorHandle | null>(null)
  const titleInputRef = useRef<HTMLTextAreaElement | null>(null)
  const didAutoFocusRef = useRef(false)
  const didHandleBodyReadyRef = useRef(false)
  const skipNextTitleBlurCommitRef = useRef(false)
  const originalTrailingNewlineRef = useRef(originalContent.endsWith('\n'))
  const prevReloadSeqRef = useRef(reloadSeq)
  const composingRef = useRef(false)

  const latestRef = useRef({ props, vaultId, draftContent, linkMode: linkState.mode })
  latestRef.current = { props, vaultId, draftContent, linkMode: linkState.mode }

  // Shared selection bar (inline formatting + Ask AI) lives inside `@helmx/ui`; it yields to the `[[` completer and AI completion.
  const selectionBarEnabled = isActiveTab && !completing && linkState.mode === null

  const assignEditorRef = useCallback((handle: MarkdownEditorHandle | null): void => {
    editorRef.current = handle
    latestRef.current.props.onEditorHandleChange?.(handle)
  }, [])

  useEffect(() => {
    const onChange = latestRef.current.props.onEditorHandleChange
    if (onChange === undefined) return
    if (editorRef.current !== null) onChange(editorRef.current)
    return () => { onChange(null) }
  }, [sessionKey])

  const commitFullDraft = useCallback((nextFull: string): void => {
    latestRef.current.draftContent = nextFull
    latestRef.current.props.onDraftChange(nextFull)
  }, [])

  useEffect(() => {
    if (reloadSeq === prevReloadSeqRef.current) return
    prevReloadSeqRef.current = reloadSeq
    originalTrailingNewlineRef.current = originalContent.endsWith('\n')
  }, [reloadSeq, originalContent])

  useEffect(() => {
    if (didAutoFocusRef.current) return
    const target = latestRef.current.props.initialFocus
    if (!target) return
    didAutoFocusRef.current = true
    if (target === 'title' && titleInputRef.current !== null) focusAtEnd(titleInputRef.current)
    else if (latestRef.current.props.onBodyEditorReady === undefined) editorRef.current?.focus('start')
  }, [])

  const handleMarkdownEditorReady = useCallback((): void => {
    if (didHandleBodyReadyRef.current) return
    didHandleBodyReadyRef.current = true
    if (latestRef.current.props.initialFocus !== 'body') return
    const onBodyReady = latestRef.current.props.onBodyEditorReady
    if (onBodyReady !== undefined && editorRef.current !== null) onBodyReady(editorRef.current)
    else editorRef.current?.focus('start')
  }, [])

  const handleMarkdownEditorModeChange = useCallback(
    (nextMode: 'wysiwyg' | 'source'): void => { if (nextMode === 'source') handleMarkdownEditorReady() },
    [handleMarkdownEditorReady],
  )

  const handleEditorChange = useCallback(
    (nextValue: string): void => {
      commitFullDraft(!originalTrailingNewlineRef.current && nextValue.endsWith('\n') ? nextValue.slice(0, -1) : nextValue)
    },
    [commitFullDraft],
  )

  const fallbackTitle = noteTitle ?? (notePath !== undefined && notePath !== '' ? getNoteBasenameTitle(notePath) : '')
  const displayTitleValue = draftTitle ?? fallbackTitle

  useEffect(() => {
    const el = titleInputRef.current
    if (el === null || typeof window === 'undefined') return
    el.style.height = 'auto'
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`
  }, [displayTitleValue])

  const handleTitleChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    latestRef.current.props.onTitleDraftChange?.(event.target.value.replace(/[\r\n]+/g, ' '))
  }, [])

  const handleTitleBlur = useCallback((): void => {
    if (skipNextTitleBlurCommitRef.current) { skipNextTitleBlurCommitRef.current = false; return }
    void latestRef.current.props.onCommitTitleRename?.({ nextFocus: null })
  }, [])

  const triggerSaveShortcut = useCallback((): void => {
    if (latestRef.current.props.isDirty) latestRef.current.props.onSave()
  }, [])

  const closeLinkCompleter = useCallback((): void => {
    linkSearchReqSeqRef.current += 1
    linkTriggerRef.current = null
    linkLookup.current = {}
    setLinkState((s) => ({ ...s, mode: null, loading: false }))
  }, [])

  const handlePickNoteLink = (item: NoteLinkCompleterItem): void => {
    const trigger = linkTriggerRef.current
    const { linkMode, vaultId, props: { notePath = '' } } = latestRef.current
    closeLinkCompleter()
    const editor = editorRef.current
    if (!editor || (linkMode === 'inline' && (trigger === null || !editor.getCursorContext().textBeforeCursor.endsWith(trigger)))) return
    const href = buildClientNoteLinkHref(vaultId, notePath, item.vault, item.path, item.heading?.id)
    const text = item.title.replace(/[\r\n]+/g, ' ').trim() || getNoteBasenameTitle(item.path)
    editor.insertLink({ href, text, replaceBefore: trigger?.length })
  }

  const searchNoteLinks = useCallback((query: string, mode: 'inline' | 'search', selected?: NoteLinkCompleterItem): void => {
    const { onSearchNotes, onReadLinkNote } = latestRef.current.props
    if (!onSearchNotes) return
    const separator = onReadLinkNote ? query.lastIndexOf('#') : -1
    const noteQuery = (separator < 0 ? query : query.slice(0, separator)).trim()
    const sectionQuery = separator < 0 ? '' : query.slice(separator + 1).trim().toLowerCase()
    const lookup = linkLookup.current
    if (selected) lookup.selected = { query: noteQuery, note: selected }
    else if (separator < 0 || lookup.selected?.query !== noteQuery) lookup.selected = undefined
    const selectedNote = lookup.selected?.note
    const anchorRect = getCaretViewportRect(containerRef.current)
    setLinkState((s) => ({ ...s, mode, query, loading: true, failed: false, anchorRect: mode === 'search' && s.mode === 'search' ? s.anchorRect : anchorRect }))
    const reqId = ++linkSearchReqSeqRef.current

    const resolveItems = async () => {
      const notes = selectedNote ? [selectedNote] : await (lookup.notes?.query === noteQuery
        ? lookup.notes : (lookup.notes = { query: noteQuery, promise: onSearchNotes(noteQuery) })).promise
      if (separator < 0 || !onReadLinkNote || reqId !== linkSearchReqSeqRef.current) return { items: notes }
      const exact = notes.filter((note) => [note.title, note.path].some((text) => text.toLowerCase() === noteQuery.toLowerCase()))
      const sectionNote = selectedNote ?? (exact.length === 1 ? exact[0] : notes.length === 1 ? notes[0] : undefined)
      if (!sectionNote) return { items: notes, chooseNoteFirst: true }
      if (lookup.sections?.vault !== sectionNote.vault || lookup.sections.path !== sectionNote.path) {
        const promise = onReadLinkNote({ vaultId: sectionNote.vault, relPath: sectionNote.path }).then((note) => extractMarkdownHeadings(note.content))
        lookup.sections = { vault: sectionNote.vault, path: sectionNote.path, promise }
      }
      const headings = await lookup.sections.promise
      const sections = headings.filter((heading) => heading.text.toLowerCase().includes(sectionQuery) || heading.id.toLowerCase().includes(sectionQuery))
      const items = sections.map((heading) => ({ ...sectionNote, title: heading.text, heading }))
      return { items: sectionQuery === '' ? [sectionNote, ...items] : items, sectionNote }
    }

    void resolveItems().then(({ items, sectionNote, chooseNoteFirst }) => {
      if (reqId === linkSearchReqSeqRef.current) setLinkState((s) => ({ ...s, items, sectionNote, chooseNoteFirst, loading: false }))
    }, () => {
      if (reqId !== linkSearchReqSeqRef.current) return
      lookup.notes = undefined
      lookup.sections = undefined
      setLinkState((s) => ({ ...s, items: [], failed: true, loading: false }))
    })
  }, [])

  const handleSearchNoteLinks = useCallback((query: string): void => searchNoteLinks(query, 'search'), [searchNoteLinks])
  const startSectionSelection = (note: NoteLinkCompleterItem): void => {
    if (!linkState.mode) return
    const query = linkState.query.includes('#') ? linkState.query : `${note.title || note.path}#`
    searchNoteLinks(query, linkState.mode, note)
  }
  const handlePickLink = (item: NoteLinkCompleterItem): void => {
    if (linkState.chooseNoteFirst) startSectionSelection(item)
    else handlePickNoteLink(item)
  }
  const restoreEditorFocus = useCallback((): boolean => {
    if (editorRef.current === null) return false
    editorRef.current.focus()
    return true
  }, [])
  const canSearchNotes = props.onSearchNotes !== undefined
  const additionalSlashCommands = useMemo<ReadonlyArray<MarkdownEditorSlashCommand> | undefined>(() => canSearchNotes ? [{
    id: 'link-note',
    label: NOTES_EDITOR_COPY.insertNoteLink,
    icon: 'link',
    keywords: ['note', '笔记', '链接', '引用'],
    onSelect: () => handleSearchNoteLinks(''),
  }] : undefined, [canSearchNotes, handleSearchNoteLinks])

  const handleCursorContextChange = useCallback((cursorCtx: MarkdownEditorCursorContext): void => {
    if (composingRef.current || latestRef.current.linkMode === 'search') return
    const match = latestRef.current.props.onSearchNotes !== undefined && !cursorCtx.inStructuredBlock
      ? DOUBLE_BRACKET_TRIGGER_RE.exec(cursorCtx.textBeforeCursor)
      : null
    if (match === null) {
      if (latestRef.current.linkMode === 'inline') closeLinkCompleter()
      return
    }
    const query = match[1] ?? ''
    linkTriggerRef.current = `[[${query}`
    searchNoteLinks(query, 'inline')
  }, [closeLinkCompleter, searchNoteLinks])

  useEffect(() => {
    if (!isActiveTab) closeLinkCompleter()
  }, [isActiveTab, closeLinkCompleter])

  const hasOpenInnerOverlay = useCallback((target: EventTarget | null): boolean => {
    if (latestRef.current.linkMode !== null) return true
    if (containerRef.current?.querySelector('.helmx-popover-content, [data-notes-link-completer="true"], [data-md-find-bar="true"]') !== null) {
      return true
    }
    return typeof Element !== 'undefined' && target instanceof Element &&
      target.closest('.helmx-popover-content, [data-md-find-bar="true"], [role="dialog"], [role="listbox"], [role="menu"]') !== null
  }, [])

  const handleEscapeDismissOrComplete = useCallback(
    (event: EscapeEventLike): boolean => {
      if (event.defaultPrevented || !isPlainEscapeKey(event) || hasOpenInnerOverlay(event.target)) return false
      if (latestRef.current.props.onCompleteEdit !== undefined) {
        event.preventDefault(); event.stopPropagation(); latestRef.current.props.onCompleteEdit()
        return true
      }
      return false
    },
    [hasOpenInnerOverlay],
  )

  const handleEditorKeyDown = useCallback(
    (event: KeyboardEvent, cursorCtx?: MarkdownEditorCursorContext): boolean | void => {
      if (event.defaultPrevented) return
      if (latestRef.current.linkMode === 'inline' && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === 'Escape')) {
        return true
      }
      if (
        event.key === 'ArrowUp' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
        cursorCtx?.isAtDocStart === true && cursorCtx.hasSelection !== true && !cursorCtx.inStructuredBlock &&
        titleInputRef.current !== null
      ) {
        event.preventDefault()
        focusAtEnd(titleInputRef.current)
        return true
      }
      if (handleEscapeDismissOrComplete(event)) return true
    },
    [handleEscapeDismissOrComplete],
  )

  const handleTitleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (handleEscapeDismissOrComplete(toEscapeEventLike(event))) {
        skipNextTitleBlurCommitRef.current = true
        return
      }
      const noMods = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      if (event.key === 'Enter' && noMods) {
        event.preventDefault()
        skipNextTitleBlurCommitRef.current = true
        const commit = latestRef.current.props.onCommitTitleRename
        if (commit !== undefined) {
          void Promise.resolve(commit({ nextFocus: 'body' })).then((resultKey) => {
            if (resultKey !== null) editorRef.current?.focus('start')
          })
        } else {
          editorRef.current?.focus('start')
        }
      } else if (
        event.key === 'ArrowDown' && noMods &&
        event.currentTarget.selectionStart === event.currentTarget.value.length &&
        event.currentTarget.selectionEnd === event.currentTarget.value.length
      ) {
        event.preventDefault()
        editorRef.current?.focus('start')
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault(); event.stopPropagation()
        triggerSaveShortcut()
      }
    },
    [handleEscapeDismissOrComplete, triggerSaveShortcut],
  )

  useEffect(() => () => {
    if (composingRef.current) { composingRef.current = false; latestRef.current.props.onComposingChange?.(false) }
  }, [])

  const setComposing = useCallback((value: boolean): void => {
    composingRef.current = value
    latestRef.current.props.onComposingChange?.(value)
    if (value) return
    // The closing IME transaction may land before compositionend; re-run the `[[` trigger once more.
    queueMicrotask(() => {
      if (composingRef.current) return
      const ctx = editorRef.current?.getCursorContext()
      if (ctx !== undefined) handleCursorContextChange(ctx)
    })
  }, [handleCursorContextChange])

  const handleContainerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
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
      if (editorRef.current !== null) {
        if (isSafeInlineImage) editorRef.current.insertImage({ src: href, alt: label })
        else editorRef.current.insertLink({ href, text: label })
        return
      }
      const current = latestRef.current.draftContent
      commitFullDraft(`${current}${current === '' || current.endsWith('\n') ? '' : '\n\n'}${markdownSnippet}`)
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
          try { insertUploadedAsset(await uploader(file), file.name || '') }
          catch { /* Caller notifies via ctx.notify. */ }
          finally { setUploadingCount((c) => Math.max(0, c - 1)) }
        }
      } catch { setUploadingCount(0) }
    },
    [insertUploadedAsset],
  )

  const editableAttachmentLinks = useMemo(
    () => (notePath ? extractNoteAssetReferences(notePath, draftContent) : []),
    [notePath, draftContent],
  )

  const handleRemoveAttachment = useCallback(
    (assetPath: string): void => {
      if (!notePath) return
      const stripped = removeAssetReferencesFromMarkdown(notePath, latestRef.current.draftContent, assetPath)
      if (stripped.removedCount === 0) return
      latestRef.current.props.onStageRemoveAsset?.(assetPath)
      if (editorRef.current !== null) editorRef.current.applyMarkdownEdit(stripped.markdown)
      else commitFullDraft(stripped.markdown)
    },
    [commitFullDraft, notePath],
  )

  const uploading = uploadingCount > 0

  const headerSlot = (
    <div className="notes-wysiwyg-header flex-col shrink-0">
      <div className="notes-wysiwyg-title-row flex-row shrink-0">
        <textarea
          ref={titleInputRef} rows={1} className="notes-wysiwyg-title-input w-full min-w-0"
          value={displayTitleValue} disabled={renamingTitle}
          placeholder={t(NOTES_EDITOR_COPY.titlePlaceholder)} aria-label={t(NOTES_EDITOR_COPY.titleLabel)}
          aria-invalid={titleError !== undefined ? true : undefined}
          aria-describedby={titleError !== undefined ? titleErrorId : undefined}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onChange={handleTitleChange} onBlur={handleTitleBlur} onKeyDown={handleTitleKeyDown}
        />
      </div>
      {titleError !== undefined ? (
        <div id={titleErrorId} className="notes-wysiwyg-title-error" role="alert">{titleError}</div>
      ) : null}
    </div>
  )

  const editableAttachmentsSection = editableAttachmentLinks.length > 0 ? (
    <NoteAttachmentsStrip
      mode="edit" locale={locale} className="notes-wysiwyg-attachments"
      items={editableAttachmentLinks} onRemove={handleRemoveAttachment}
    />
  ) : null

  return (
    <UiLocaleProvider locale={locale}>
      <div
        ref={containerRef}
        className="notes-wysiwyg-container flex-col flex-1"
        onKeyDown={handleContainerKeyDown}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
      >
        <MarkdownEditor
          ref={assignEditorRef} variant="document" className="notes-wysiwyg-root" allowSourceMode={false}
          toolbarLayout="blocks" additionalSlashCommands={additionalSlashCommands} enableSelectionBar={selectionBarEnabled} loadingContent={loadingContent}
          onAskSelection={onAskSelection} askSelectionTitle={onAskSelection !== undefined ? resolveLocalizedText(NOTES_COPY.askAi, locale) : undefined}
          value={draftContent} placeholder={t(NOTES_EDITOR_COPY.bodyPlaceholder)} onChange={handleEditorChange}
          headerSlot={headerSlot}
          belowEditorSlot={editableAttachmentsSection ?? undefined}
          footerSlot={
            uploading ? (
              <div className="notes-wysiwyg-status flex-row shrink-0">
                <span className="notes-wysiwyg-uploading font-medium">{t(NOTES_EDITOR_COPY.uploadingAttachment)}</span>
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
          onReady={handleMarkdownEditorReady}
          onModeChange={handleMarkdownEditorModeChange}
          loader={loader}
        />
        <NoteLinkCompleter
          open={linkState.mode !== null} query={linkState.query} items={linkState.items} loading={linkState.loading}
          locale={locale} currentVaultId={vaultId} anchorRect={linkState.anchorRect} inputRef={containerRef}
          sectionNote={linkState.sectionNote} chooseNoteFirst={linkState.chooseNoteFirst} failed={linkState.failed}
          onPick={handlePickLink} onClose={closeLinkCompleter}
          onChooseSection={linkState.mode === 'search' && props.onReadLinkNote ? startSectionSelection : undefined}
          onSearchChange={linkState.mode === 'search' ? handleSearchNoteLinks : undefined}
          onReturnFocus={restoreEditorFocus}
        />
      </div>
    </UiLocaleProvider>
  )
}
