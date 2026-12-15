/**
 * Thin Notes domain wrapper around `@helmx/ui` `<MarkdownEditor variant="document" allowSourceMode={false} />`
 * for `builtin:notes`. Fast Refresh compliant: exports only React components and TS types.
 */
import './editor.css'
import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode,
} from 'react'
import {
  MarkdownEditor, SelectionAskBar, UiLocaleProvider, resolveLocalizedText, useSelectionAsk,
  type MarkdownEditorCursorContext, type MarkdownEditorHandle, type MarkdownEditorLoader,
  type MarkdownEditorResolvedImage,
} from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { NOTES_COPY, NOTES_EDITOR_COPY } from './copy.ts'
import { extractNoteAssetLinks, removeAssetReferencesFromMarkdown, type UploadedVaultAsset } from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { NoteLinkCompleter, type NoteLinkCompleterAnchorRect, type NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import { NOTES_DEFAULT_VAULT_ID, buildClientNoteMarkdownLink, getNoteBasenameTitle } from './models.ts'
import { isModEnterKey, isPlainEscapeKey } from './shortcuts.ts'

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
  onBodyEditorReady?: (editor: MarkdownEditorHandle) => void
  onEditorHandleChange?: (editor: MarkdownEditorHandle | null) => void
  loader?: MarkdownEditorLoader
}

const DOUBLE_BRACKET_TRIGGER_RE = /\[\[([^\[\]\n]*)$/

function replaceLastOccurrenceBeforeOffset(
  haystack: string, needle: string, replacement: string, approxEndOffset?: number,
): string | null {
  if (needle === '') return null
  const searchFrom = approxEndOffset !== undefined ? Math.min(haystack.length, Math.max(0, approxEndOffset)) : haystack.length
  const idx = haystack.lastIndexOf(needle, searchFrom)
  const hit = idx !== -1 ? idx : haystack.lastIndexOf(needle)
  return hit === -1 ? null : `${haystack.slice(0, hit)}${replacement}${haystack.slice(hit + needle.length)}`
}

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

function collapseEditorSelection(container: HTMLElement | null): void {
  const doc = container?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
  const sel = doc?.getSelection?.() ?? (typeof window !== 'undefined' ? window.getSelection?.() : null)
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return
  const range = sel.getRangeAt(0)
  if (container !== null && !container.contains(range.startContainer) && !container.contains(range.endContainer)) return
  try {
    if (typeof sel.collapseToEnd === 'function') sel.collapseToEnd()
    else sel.collapse(range.endContainer, range.endOffset)
    if (!sel.isCollapsed) sel.removeAllRanges()
  } catch {
    try { sel.removeAllRanges() } catch { /* ignore */ }
  }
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
    reloadSeq = 0, onAskSelection, onLinkClick, resolveImageSrc, onUploadAsset, loader,
  } = props

  const locale = usePluginLocale()
  const titleErrorId = useId()
  const t = useCallback(
    (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale),
    [locale],
  )

  const [uploadingCount, setUploadingCount] = useState(0)
  const [linkState, setLinkState] = useState<{
    open: boolean; query: string; items: NoteLinkCompleterItem[]; loading: boolean; anchorRect: NoteLinkCompleterAnchorRect | null
  }>({ open: false, query: '', items: [], loading: false, anchorRect: null })
  const linkSearchReqSeqRef = useRef(0)
  const linkTriggerInfoRef = useRef<{ query: string; textBeforeLength: number } | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorSurfaceRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MarkdownEditorHandle | null>(null)
  const titleInputRef = useRef<HTMLTextAreaElement | null>(null)
  const didAutoFocusRef = useRef(false)
  const didHandleBodyReadyRef = useRef(false)
  const skipNextTitleBlurCommitRef = useRef(false)
  const originalTrailingNewlineRef = useRef(originalContent.endsWith('\n'))
  const prevReloadSeqRef = useRef(reloadSeq)
  const composingRef = useRef(false)

  const latestRef = useRef({ props, vaultId, draftContent, linkOpen: linkState.open })
  latestRef.current = { props, vaultId, draftContent, linkOpen: linkState.open }

  const extractEditorSelection = useCallback(
    (container: HTMLElement, selection: Selection, range: Range): { text: string; data: string } | null => {
      const prose = container.querySelector<HTMLElement>('.helmx-md-prosemirror')
      if (!prose || !prose.contains(range.startContainer) || !prose.contains(range.endContainer)) return null
      const startEl = range.startContainer.nodeType === 1 ? (range.startContainer as Element) : range.startContainer.parentElement
      const endEl = range.endContainer.nodeType === 1 ? (range.endContainer as Element) : range.endContainer.parentElement
      if (
        Boolean(startEl?.closest('.helmx-md-codeblock-header, .helmx-md-code-preview')) ||
        Boolean(endEl?.closest('.helmx-md-codeblock-header, .helmx-md-code-preview'))
      ) {
        return null
      }
      const text = selection.toString().trim()
      return text !== '' ? { text, data: text } : null
    },
    [],
  )

  const selectionAskEnabled = isActiveTab && onAskSelection !== undefined && !completing && !linkState.open
  const selectionAsk = useSelectionAsk({
    containerRef: editorSurfaceRef,
    enabled: selectionAskEnabled,
    extract: extractEditorSelection,
  })
  useEffect(() => { selectionAsk.clear(false) }, [reloadSeq, selectionAsk.clear])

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
    linkTriggerInfoRef.current = null
    setLinkState((s) => ({ ...s, open: false, loading: false }))
  }, [])

  const handlePickNoteLink = useCallback(
    (item: NoteLinkCompleterItem): void => {
      const trigger = linkTriggerInfoRef.current
      closeLinkCompleter()
      if (trigger === null) return
      const mdLink = buildClientNoteMarkdownLink(
        latestRef.current.vaultId, latestRef.current.props.notePath ?? '', item.vault, item.path, item.title,
      )
      const rawTriggerToken = `[[${trigger.query}`
      const nextContent = replaceLastOccurrenceBeforeOffset(
        latestRef.current.draftContent, rawTriggerToken, mdLink, trigger.textBeforeLength,
      )
      if (nextContent !== null && editorRef.current !== null) editorRef.current.applyMarkdownEdit(nextContent)
      else if (editorRef.current !== null) editorRef.current.replaceBeforeCursor(rawTriggerToken.length, mdLink)
      else if (nextContent !== null) commitFullDraft(nextContent)
    },
    [closeLinkCompleter, commitFullDraft],
  )

  const handleCursorContextChange = useCallback(
    (cursorCtx: MarkdownEditorCursorContext): void => {
      const searchFn = latestRef.current.props.onSearchNotes
      const match = searchFn !== undefined && !cursorCtx.inStructuredBlock
        ? DOUBLE_BRACKET_TRIGGER_RE.exec(cursorCtx.textBeforeCursor)
        : null
      if (match === null || searchFn === undefined) {
        if (latestRef.current.linkOpen) closeLinkCompleter()
        return
      }
      const query = match[1] ?? ''
      linkTriggerInfoRef.current = { query, textBeforeLength: cursorCtx.textBeforeCursor.length }
      setLinkState((s) => ({ ...s, open: true, query, loading: true, anchorRect: getCaretViewportRect(containerRef.current) }))
      const reqId = (linkSearchReqSeqRef.current += 1)
      void searchFn(query)
        .then((items) => { if (linkSearchReqSeqRef.current === reqId) setLinkState((s) => ({ ...s, items, loading: false })) })
        .catch(() => { if (linkSearchReqSeqRef.current === reqId) setLinkState((s) => ({ ...s, items: [], loading: false })) })
    },
    [closeLinkCompleter],
  )

  const hasOpenInnerOverlay = useCallback((target: EventTarget | null): boolean => {
    if (latestRef.current.linkOpen) return true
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
      if (latestRef.current.linkOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === 'Escape')) {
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
      if (isModEnterKey(event)) {
        event.preventDefault(); event.stopPropagation(); latestRef.current.props.onCompleteEdit?.()
        return true
      }
      if (handleEscapeDismissOrComplete(event)) return true
    },
    [handleEscapeDismissOrComplete],
  )

  const handleTitleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (isModEnterKey(event)) {
        event.preventDefault(); event.stopPropagation()
        skipNextTitleBlurCommitRef.current = true
        latestRef.current.props.onCompleteEdit?.()
        return
      }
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
  }, [])

  const handleContainerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (isModEnterKey(event)) {
        event.preventDefault(); event.stopPropagation(); latestRef.current.props.onCompleteEdit?.()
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
    () => (notePath ? extractNoteAssetLinks(notePath, draftContent) : []),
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
        <div ref={editorSurfaceRef} className="flex-col flex-1 min-w-0" {...selectionAsk.containerProps}>
          <MarkdownEditor
            ref={assignEditorRef} variant="document" className="notes-wysiwyg-root" allowSourceMode={false}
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
        </div>
        {onAskSelection !== undefined ? (
          <SelectionAskBar
            open={selectionAsk.open}
            selectionText={selectionAsk.text}
            placement={selectionAsk.placement}
            anchorRect={selectionAsk.anchorRect}
            locale={locale}
            askTitle={resolveLocalizedText(NOTES_COPY.askAi, locale)}
            active={selectionAskEnabled}
            onAskSelection={(selected) => {
              selectionAsk.clear(false)
              collapseEditorSelection(editorSurfaceRef.current)
              onAskSelection(selected)
            }}
            onDismiss={() => {
              selectionAsk.clear(false)
              collapseEditorSelection(editorSurfaceRef.current)
            }}
          />
        ) : null}
        <NoteLinkCompleter
          open={linkState.open} query={linkState.query} items={linkState.items} loading={linkState.loading}
          locale={locale} currentVaultId={vaultId} anchorRect={linkState.anchorRect} inputRef={containerRef}
          onPick={handlePickNoteLink} onClose={closeLinkCompleter}
        />
      </div>
    </UiLocaleProvider>
  )
}
