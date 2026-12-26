/**
 * Thin Notes domain wrapper around `@helmx/ui` `<MarkdownEditor variant="document" allowSourceMode={false} />`
 * for `builtin:notes`: slim block toolbar plus the shared selection bar (inline formatting + Ask AI).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './editor.css'
import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject,
} from 'react'
import {
  MarkdownEditor, UiLocaleProvider, isImeComposingEvent, resolveLocalizedText,
  type MarkdownEditorCursorContext, type MarkdownEditorHandle, type MarkdownEditorLoader,
  type MarkdownEditorSlashCommand,
} from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { NOTES_COPY, NOTES_EDITOR_COPY } from './copy.ts'
import { extractNoteAssetReferences, removeAssetReferencesFromMarkdown, type UploadedVaultAsset } from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { NoteLinkCompleter, type NoteLinkCompleterAnchorRect, type NoteLinkCompleterItem, type NoteLinkCompleterProps } from './NoteLinkCompleter.tsx'
import { getNoteBasenameTitle, buildClientNoteLinkHref, type NoteTabSession, type NoteReadResult, isNoteSessionDirty } from './models.ts'
import { extractMarkdownHeadings, type MarkdownHeadingItem } from './toc.ts'
import type { NotesWorkspaceStore } from './notes-workspace-store.ts'
import { isPlainEscapeKey } from './shortcuts.ts'

export interface NoteWysiwygEditorProps {
  session: NoteTabSession
  note: NoteReadResult
  store: NotesWorkspaceStore
  editorRef: RefObject<MarkdownEditorHandle | null>
  isActiveTab: boolean
  onBodyEditorReady: (editor: MarkdownEditorHandle) => void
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

export function NoteWysiwygEditor({ session, note, store, editorRef: hostEditorRef, isActiveTab, onBodyEditorReady, loader, loadingContent }: NoteWysiwygEditorProps): ReactNode {
  const { vaultId, path: notePath, key, draftTitle, titleError, renamingTitle, draftContent, completing, reloadSeq } = session
  const locale = usePluginLocale()
  const titleErrorId = useId()
  const t = (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale)

  const [uploadingCount, setUploadingCount] = useState(0)
  const [linkState, setLinkState] = useState<Pick<NoteLinkCompleterProps,
    'query' | 'items' | 'sectionNote' | 'chooseNoteFirst' | 'failed' | 'loading' | 'anchorRect'> & {
    mode: 'inline' | 'search' | null
  }>({ mode: null, query: '', items: [], loading: false, anchorRect: null })
  const linkSearchReqSeqRef = useRef(0)
  const linkLookup = useRef<{
    notes?: { query: string; promise: Promise<NoteLinkCompleterItem[]> }
    sections?: { vault: string; path: string; promise: Promise<MarkdownHeadingItem[]> }
    selected?: { query: string; note: NoteLinkCompleterItem }
  }>({})
  const linkTriggerRef = useRef<string | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  // Pending uploads and title commits must never target a later mount in the same pane.
  const editorRef = useRef<MarkdownEditorHandle>(null)
  const attachEditor = useCallback((editor: MarkdownEditorHandle | null) => {
    hostEditorRef.current = editorRef.current = editor
  }, [hostEditorRef])
  const titleInputRef = useRef<HTMLTextAreaElement | null>(null)
  const titleFocused = useRef(false)
  const bodyReady = useRef(false)
  const skipNextTitleBlurCommitRef = useRef(false)
  const originalTrailingNewlineRef = useRef(note.content.endsWith('\n'))
  const prevReloadSeqRef = useRef(reloadSeq)
  const composingRef = useRef(false)

  const latestRef = useRef({ key, draftContent, linkMode: linkState.mode })
  latestRef.current = { key, draftContent, linkMode: linkState.mode }

  // Shared selection bar (inline formatting + Ask AI) lives inside `@helmx/ui`; it yields to the `[[` completer and AI completion.
  const selectionBarEnabled = isActiveTab && !completing && linkState.mode === null

  const commitFullDraft = useCallback((nextFull: string): void => {
    latestRef.current.draftContent = nextFull
    store.setDraftContent(latestRef.current.key, nextFull)
  }, [store])

  useEffect(() => {
    if (reloadSeq === prevReloadSeqRef.current) return
    prevReloadSeqRef.current = reloadSeq
    originalTrailingNewlineRef.current = note.content.endsWith('\n')
  }, [reloadSeq, note.content])

  useEffect(() => {
    if (!titleFocused.current && session.initialEditFocus === 'title' && titleInputRef.current) {
      titleFocused.current = true
      focusAtEnd(titleInputRef.current)
    }
  }, [])

  const handleMarkdownEditorReady = () => {
    if (bodyReady.current) return
    bodyReady.current = true
    if (session.initialEditFocus === 'body' && editorRef.current) onBodyEditorReady(editorRef.current)
  }

  const handleEditorChange = (value: string) => {
    commitFullDraft(!originalTrailingNewlineRef.current && value.endsWith('\n') ? value.slice(0, -1) : value)
  }

  const displayTitleValue = draftTitle ?? note.title ?? getNoteBasenameTitle(notePath)

  useEffect(() => {
    const el = titleInputRef.current
    if (el === null || typeof window === 'undefined') return
    el.style.height = 'auto'
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`
  }, [displayTitleValue])

  const handleTitleBlur = (): void => {
    if (skipNextTitleBlurCommitRef.current) { skipNextTitleBlurCommitRef.current = false; return }
    void store.commitTitleRename(key, { nextFocus: null })
  }

  const triggerSaveShortcut = () => {
    if (isNoteSessionDirty(session)) void store.saveEdit(key)
  }

  const closeLinkCompleter = useCallback((): void => {
    linkSearchReqSeqRef.current += 1
    linkTriggerRef.current = null
    linkLookup.current = {}
    setLinkState((s) => ({ ...s, mode: null, loading: false }))
  }, [])

  const handlePickLink = (item: NoteLinkCompleterItem): void => {
    if (linkState.chooseNoteFirst) return startSectionSelection(item)
    const trigger = linkTriggerRef.current
    const { mode: linkMode } = linkState
    closeLinkCompleter()
    const editor = editorRef.current
    if (!editor || (linkMode === 'inline' && (trigger === null || !editor.getCursorContext().textBeforeCursor.endsWith(trigger)))) return
    const href = buildClientNoteLinkHref(vaultId, notePath, item.vault, item.path, item.heading?.id)
    const text = item.title.replace(/[\r\n]+/g, ' ').trim() || getNoteBasenameTitle(item.path)
    editor.insertLink({ href, text, replaceBefore: trigger?.length })
  }

  const searchNoteLinks = useCallback((query: string, mode: 'inline' | 'search', selected?: NoteLinkCompleterItem): void => {
    const separator = query.lastIndexOf('#')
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
        ? lookup.notes : (lookup.notes = { query: noteQuery, promise: store.searchNotesForLink(noteQuery) })).promise
      if (separator < 0 || reqId !== linkSearchReqSeqRef.current) return { items: notes }
      const exact = notes.filter((note) => [note.title, note.path].some((text) => text.toLowerCase() === noteQuery.toLowerCase()))
      const sectionNote = selectedNote ?? (exact.length === 1 ? exact[0] : notes.length === 1 ? notes[0] : undefined)
      if (!sectionNote) return { items: notes, chooseNoteFirst: true }
      if (lookup.sections?.vault !== sectionNote.vault || lookup.sections.path !== sectionNote.path) {
        const promise = store.readNotePreview({ vaultId: sectionNote.vault, relPath: sectionNote.path }).then((note) => extractMarkdownHeadings(note.content))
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
  }, [store])

  const handleSearchNoteLinks = useCallback((query: string): void => searchNoteLinks(query, 'search'), [searchNoteLinks])
  const startSectionSelection = (note: NoteLinkCompleterItem): void => {
    if (!linkState.mode) return
    const query = linkState.query.includes('#') ? linkState.query : `${note.title || note.path}#`
    searchNoteLinks(query, linkState.mode, note)
  }
  const restoreEditorFocus = useCallback((): boolean => {
    if (editorRef.current === null) return false
    editorRef.current.focus()
    return true
  }, [])
  const additionalSlashCommands = useMemo<ReadonlyArray<MarkdownEditorSlashCommand>>(() => [{
    id: 'link-note',
    label: NOTES_EDITOR_COPY.insertNoteLink,
    icon: 'link',
    keywords: ['note', '笔记', '链接', '引用'],
    onSelect: () => handleSearchNoteLinks(''),
  }], [handleSearchNoteLinks])

  const handleCursorContextChange = useCallback((cursorCtx: MarkdownEditorCursorContext): void => {
    if (composingRef.current || latestRef.current.linkMode === 'search') return
    const match = !cursorCtx.inStructuredBlock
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

  const finishOnEscape = (event: KeyboardEvent | ReactKeyboardEvent): boolean => {
    if (event.defaultPrevented || !isPlainEscapeKey(event) || linkState.mode) return false
    const overlay = '.helmx-popover-content, [data-md-find-bar="true"]'
    if (containerRef.current?.querySelector(`${overlay}, [data-notes-link-completer="true"]`) !== null) return false
    if (event.target instanceof Element && event.target.closest(`${overlay}, [role="dialog"], [role="listbox"], [role="menu"]`)) return false
    event.preventDefault()
    event.stopPropagation()
    void store.completeEdit(key)
    return true
  }

  const handleEditorKeyDown = (event: KeyboardEvent, cursor: MarkdownEditorCursorContext): boolean | void => {
    if (event.defaultPrevented) return
    if (linkState.mode === 'inline' && ['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return true
    if (event.key === 'ArrowUp' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
        cursor.isAtDocStart && !cursor.hasSelection && !cursor.inStructuredBlock && titleInputRef.current) {
      event.preventDefault()
      focusAtEnd(titleInputRef.current)
      return true
    }
    if (finishOnEscape(event)) return true
  }

  const handleTitleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.defaultPrevented || isImeComposingEvent(event)) return
    if (finishOnEscape(event)) {
      skipNextTitleBlurCommitRef.current = true
      return
    }
    const { key: pressed, metaKey, ctrlKey, altKey, shiftKey, currentTarget: title } = event
    if (altKey || shiftKey) return
    if (metaKey || ctrlKey) {
      if (pressed.toLowerCase() !== 's') return
      event.preventDefault()
      event.stopPropagation()
      triggerSaveShortcut()
    } else if (pressed === 'Enter') {
      event.preventDefault()
      skipNextTitleBlurCommitRef.current = true
      void store.commitTitleRename(key, { nextFocus: 'body' }).then(result => {
        if (result !== null) editorRef.current?.focus('start')
      })
    } else if (pressed === 'ArrowDown' && title.selectionStart === title.value.length && title.selectionEnd === title.value.length) {
      event.preventDefault()
      editorRef.current?.focus('start')
    }
  }

  useEffect(() => () => {
    if (composingRef.current) { composingRef.current = false; store.setEditorComposing(latestRef.current.key, false) }
  }, [store])

  const setComposing = useCallback((value: boolean): void => {
    composingRef.current = value
    store.setEditorComposing(latestRef.current.key, value)
    if (value) return
    // The closing IME transaction may land before compositionend; re-run the `[[` trigger once more.
    queueMicrotask(() => {
      if (composingRef.current) return
      const ctx = editorRef.current?.getCursorContext()
      if (ctx !== undefined) handleCursorContextChange(ctx)
    })
  }, [handleCursorContextChange, store, editorRef])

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
      const { key } = latestRef.current
      if (files.length === 0) return
      setUploadingCount((c) => c + files.length)
      try {
        for (const file of files) {
          try { insertUploadedAsset(await store.uploadAssetForNote(key, file), file.name || '') }
          catch { /* Caller notifies via ctx.notify. */ }
          finally { setUploadingCount((c) => Math.max(0, c - 1)) }
        }
      } catch { setUploadingCount(0) }
    },
    [store, insertUploadedAsset],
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
      store.stageRemoveAssetForNote(key, assetPath)
      if (editorRef.current !== null) editorRef.current.applyMarkdownEdit(stripped.markdown)
      else commitFullDraft(stripped.markdown)
    },
    [commitFullDraft, notePath, store, key, editorRef],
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
          onChange={event => store.setDraftTitle(key, event.target.value.replace(/[\r\n]+/g, ' '))} onBlur={handleTitleBlur} onKeyDown={handleTitleKeyDown}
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
        onKeyDown={finishOnEscape}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
      >
        <MarkdownEditor
          ref={attachEditor} variant="document" className="notes-wysiwyg-root" allowSourceMode={false}
          toolbarLayout="blocks" additionalSlashCommands={additionalSlashCommands} enableSelectionBar={selectionBarEnabled} loadingContent={loadingContent}
          onAskSelection={text => void store.askAiForSelection(key, text)} askSelectionTitle={resolveLocalizedText(NOTES_COPY.askAi, locale)}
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
          onLinkClick={(href, event) => void store.handleMarkdownLinkClick(key, href, event)}
          resolveImageSrc={store.getResolveImageForNote(key)}
          onUploadFiles={handleUploadFiles}
          uploading={uploading}
          onReady={handleMarkdownEditorReady}
          onModeChange={mode => { if (mode === 'source') handleMarkdownEditorReady() }}
          loader={loader}
        />
        <NoteLinkCompleter
          open={linkState.mode !== null} {...linkState}
          locale={locale} currentVaultId={vaultId} inputRef={containerRef}
          onPick={handlePickLink} onClose={closeLinkCompleter}
          onChooseSection={linkState.mode === 'search' ? startSectionSelection : undefined}
          onSearchChange={linkState.mode === 'search' ? handleSearchNoteLinks : undefined}
          onReturnFocus={restoreEditorFocus}
        />
      </div>
    </UiLocaleProvider>
  )
}
