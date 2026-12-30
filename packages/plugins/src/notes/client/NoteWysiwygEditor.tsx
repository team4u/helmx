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
  type MarkdownEditorSlashCommand, type SelectionTextAction,
} from '@helmx/ui'
import { usePluginLocale, usePluginQuery } from '@helmx/plugin-client'
import { NOTES_COPY, NOTES_EDITOR_COPY } from './copy.ts'
import { extractNoteAssetReferences, removeAssetReferencesFromMarkdown, type UploadedVaultAsset } from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { NoteLinkCompleter, type NoteLinkCompleterAnchorRect, type NoteLinkCompleterItem, type NoteLinkCompleterProps } from './NoteLinkCompleter.tsx'
import { getNoteBasenameTitle, buildClientNoteLinkHref, vaultActionParam, type NoteTabSession, type NoteReadResult, isNoteSessionDirty } from './models.ts'
import type { SearchNotesResult } from '../contracts.js'
import { extractMarkdownHeadings } from './toc.ts'
import type { NotesWorkspaceStore } from './notes-workspace-store.ts'
import { isPlainEscapeKey } from './shortcuts.ts'

export interface NoteWysiwygEditorProps {
  session: NoteTabSession
  note: NoteReadResult
  store: NotesWorkspaceStore
  editorRef: RefObject<MarkdownEditorHandle | null>
  isActiveTab: boolean
  textActions: readonly SelectionTextAction[]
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

interface LinkSearch {
  mode: 'inline' | 'search'
  query: string
  anchorRect: NoteLinkCompleterAnchorRect | null
  selected?: NoteLinkCompleterItem
}

// The note query stays mounted while the user filters its headings. Closing the
// picker drops both queries, including a failed lookup or a late response.
function LinkSuggestions({ search, store, choose, ...props }: {
  search: LinkSearch
  store: NotesWorkspaceStore
  choose: (note: NoteLinkCompleterItem) => void
} & Pick<NoteLinkCompleterProps, 'locale' | 'currentVaultId' | 'inputRef' | 'onPick' | 'onClose' | 'onSearchChange' | 'onReturnFocus'>) {
  const { query, mode, anchorRect, selected } = search
  const hash = query.lastIndexOf('#')
  const term = (hash < 0 ? query : query.slice(0, hash)).trim()
  const filter = query.slice(hash + 1).trim().toLowerCase()
  const results = usePluginQuery<SearchNotesResult>('search', { query: term, limit: 15 }, { enabled: !selected })
  const notes = (results.data?.hits ?? []).map(({ vault, path, title }) => ({ vault, path, title, vaultLabel: store.vaultLabel(vault) }))
  const exact = notes.filter(n => [n.title, n.path].some(text => text.toLowerCase() === term.toLowerCase()))
  const sectionNote = hash < 0 ? undefined : selected ?? (exact.length === 1 ? exact[0] : notes.length === 1 ? notes[0] : undefined)
  const read = usePluginQuery<NoteReadResult>('read', sectionNote ? { ...vaultActionParam(sectionNote.vault), path: sectionNote.path } : {}, { enabled: !!sectionNote })
  const headings = useMemo(() => read.data ? extractMarkdownHeadings(read.data.content) : [], [read.data])
  const request = sectionNote ? read : results
  const chooseNoteFirst = hash >= 0 && !sectionNote
  let items: NoteLinkCompleterItem[] = notes
  if (sectionNote) {
    items = headings.filter(h => [h.text, h.id].some(text => text.toLowerCase().includes(filter)))
      .map(heading => ({ ...sectionNote, title: heading.text, heading }))
    if (!filter) items.unshift(sectionNote)
  }
  return <NoteLinkCompleter {...props} open query={query} anchorRect={anchorRect} sectionNote={sectionNote}
    loading={!request.ready && request.error === undefined} failed={request.error !== undefined} items={request.ready ? items : []}
    chooseNoteFirst={chooseNoteFirst} onPick={chooseNoteFirst ? choose : props.onPick}
    onChooseSection={mode === 'search' ? choose : undefined} />
}

export function NoteWysiwygEditor({ session, note, store, editorRef: hostEditorRef, isActiveTab, onBodyEditorReady, loader, loadingContent, textActions }: NoteWysiwygEditorProps): ReactNode {
  const { vaultId, path: notePath, key, draftTitle, titleError, renamingTitle, draftContent, completing, reloadSeq } = session
  const locale = usePluginLocale()
  const titleErrorId = useId()
  const t = (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale)

  const [uploadingCount, setUploadingCount] = useState(0)
  const [linkState, setLinkState] = useState<LinkSearch>()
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

  const latestRef = useRef({ key, draftContent, linkMode: linkState?.mode })
  latestRef.current = { key, draftContent, linkMode: linkState?.mode }

  // Shared selection bar (inline formatting + Ask AI) lives inside `@helmx/ui`; it yields to the `[[` completer and AI completion.
  const selectionBarEnabled = isActiveTab && !completing && !linkState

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
    setLinkState(undefined)
  }, [])

  const handlePickLink = (item: NoteLinkCompleterItem): void => {
    const trigger = linkState?.mode === 'inline' ? `[[${linkState.query}` : undefined
    closeLinkCompleter()
    const editor = editorRef.current
    if (!editor || (trigger && !editor.getCursorContext().textBeforeCursor.endsWith(trigger))) return
    const href = buildClientNoteLinkHref(vaultId, notePath, item.vault, item.path, item.heading?.id)
    const text = item.title.replace(/[\r\n]+/g, ' ').trim() || getNoteBasenameTitle(item.path)
    editor.insertLink({ href, text, replaceBefore: trigger?.length })
  }

  const searchNoteLinks = useCallback((query: string, mode: LinkSearch['mode'], note?: NoteLinkCompleterItem) => {
    const anchor = getCaretViewportRect(containerRef.current)
    const prefix = (text: string) => text.slice(0, text.lastIndexOf('#')).trim()
    setLinkState(prev => ({
      mode, query, anchorRect: mode === 'search' && prev?.mode === mode ? prev.anchorRect : anchor,
      selected: note ?? (prev && query.includes('#') && prefix(query) === prefix(prev.query) ? prev.selected : undefined),
    }))
  }, [])
  const handleSearchNoteLinks = useCallback((query: string) => searchNoteLinks(query, 'search'), [searchNoteLinks])
  const startSectionSelection = (note: NoteLinkCompleterItem) => {
    if (linkState) searchNoteLinks(linkState.query.includes('#') ? linkState.query : `${note.title || note.path}#`, linkState.mode, note)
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
    searchNoteLinks(query, 'inline')
  }, [closeLinkCompleter, searchNoteLinks])

  useEffect(() => {
    if (!isActiveTab) closeLinkCompleter()
  }, [isActiveTab, closeLinkCompleter])

  const finishOnEscape = (event: KeyboardEvent | ReactKeyboardEvent): boolean => {
    if (event.defaultPrevented || !isPlainEscapeKey(event) || linkState?.mode) return false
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
    if (linkState?.mode === 'inline' && ['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return true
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
          additionalSelectionActions={textActions}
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
        {linkState && <LinkSuggestions search={linkState} store={store} choose={startSectionSelection}
          locale={locale} currentVaultId={vaultId} inputRef={containerRef}
          onPick={handlePickLink} onClose={closeLinkCompleter}
          onSearchChange={linkState?.mode === 'search' ? handleSearchNoteLinks : undefined}
          onReturnFocus={restoreEditorFocus}
        />}
      </div>
    </UiLocaleProvider>
  )
}
