/**
 * Shared reading & editing surface for a single Vault Markdown note (`NoteBodySurface`),
 * mounted inside `NoteReaderPane` with dual-mode Headless Milkdown WYSIWYG + Source editing,
 * reading-mode `SelectionAskBar`, double-click prose-to-edit, and quiet `NoteBacklinksSection`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  HelmxIcon,
  KvGrid,
  LoadingState,
  Stack,
  type MarkdownEditorLoader,
} from '@helmx/ui'
import { MarkdownView, usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { NOTES_DEFAULT_VAULT_ID, type NoteReadResult } from './models.ts'
import { extractNoteAssetLinks, type UploadedVaultAsset } from './asset-cache.ts'
import { splitNoteSegments } from './note-segments.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { NoteBacklinksSection } from './NoteBacklinksSection.tsx'
import { type NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import { NoteWysiwygEditor, type NoteRewriteRequest } from './NoteWysiwygEditor.tsx'
import {
  SelectionAskBar,
  type SelectionAnchorRect,
  type SelectionAskBarPlacement,
} from './SelectionAskBar.tsx'
import { NOTES_COPY, notesPropertiesToggleLabel } from './copy.ts'

const PROSE_DBLCLICK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote'
const PROSE_DBLCLICK_IGNORE_SELECTOR = 'a, button, pre, code, input, textarea'
const MOBILE_SELECTION_MAX_WIDTH = 680
const TOUCH_SELECTION_DEBOUNCE_MS = 150

interface ReadingSelectionState {
  text: string
  anchorRect: SelectionAnchorRect | null
  placement: SelectionAskBarPlacement
}

const EMPTY_SELECTION: ReadingSelectionState = {
  text: '',
  anchorRect: null,
  placement: 'floating',
}

export interface NoteBodySurfaceProps {
  locale: HelmxLocale
  vaultId?: string
  vaultLabels?: Readonly<Record<string, string>>
  notePath: string
  sessionKey?: string
  mountId?: string
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  isActiveTab?: boolean
  scrollContainerRef?: RefObject<HTMLElement | null>
  draftContent: string
  draftTitle?: string
  titleError?: string
  renamingTitle?: boolean
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onTitleDraftChange?: (nextTitle: string) => void
  onCommitTitleRename?: (options?: { nextFocus?: 'title' | 'body' | null }) => Promise<string | null> | void
  onDraftChange: (value: string) => void
  onSave: () => void
  onCompleteEdit?: () => void
  onRetryRead: () => void
  onCloseTab?: () => void
  onReloadFromDisk: () => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  onOpenNoteTarget?: (vaultId: string, relPath: string) => void
  onAskSelection?: (selectionText: string) => void
  onDoubleClickParagraph?: () => void
  onSearchNotes?: (query: string) => Promise<NoteLinkCompleterItem[]>
  onRewriteSelection?: (request: NoteRewriteRequest) => Promise<string>
  resolveImage?: MarkdownViewProps['resolveImage']
  onDownloadAsset?: (assetPath: string, filename?: string) => Promise<void>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  onStageRemoveAsset?: (assetPath: string) => void
  editorLoader?: MarkdownEditorLoader
}

export function NoteBodySurface(props: NoteBodySurfaceProps): ReactNode {
  const {
    locale,
    vaultId = NOTES_DEFAULT_VAULT_ID,
    vaultLabels,
    notePath,
    sessionKey,
    mountId,
    note,
    loading,
    error,
    editing,
    isActiveTab = true,
    scrollContainerRef,
    draftContent,
    draftTitle,
    titleError,
    renamingTitle = false,
    isDirty,
    saving,
    saveConflict,
    saveError,
    reloadSeq = 0,
    initialFocus = null,
    portalContainer,
    onTitleDraftChange,
    onCommitTitleRename,
    onDraftChange,
    onSave,
    onCompleteEdit,
    onRetryRead,
    onCloseTab,
    onReloadFromDisk,
    onLinkClick,
    onOpenNoteTarget,
    onAskSelection,
    onDoubleClickParagraph,
    onSearchNotes,
    onRewriteSelection,
    resolveImage,
    onDownloadAsset,
    onUploadAsset,
    onStageRemoveAsset,
    editorLoader,
  } = props

  const t = usePluginTranslator()
  const [propsOpen, setPropsOpen] = useState(false)
  const [rawOpen, setRawOpen] = useState(false)
  const [selectionState, setSelectionState] = useState<ReadingSelectionState>(EMPTY_SELECTION)
  const readerProseRef = useRef<HTMLDivElement | null>(null)
  const lastPointerTypeRef = useRef<'mouse' | 'touch' | 'pen'>('mouse')
  const pointerDownActiveRef = useRef(false)
  const touchDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearDebounceTimer = useCallback((): void => {
    if (touchDebounceTimerRef.current !== null) {
      clearTimeout(touchDebounceTimerRef.current)
      touchDebounceTimerRef.current = null
    }
  }, [])

  const clearFloatingSelection = useCallback((): void => {
    setSelectionState((prev) => (prev.text !== '' && prev.placement === 'floating' ? EMPTY_SELECTION : prev))
  }, [])

  const clearSelectionBar = useCallback(
    (clearDomSelection = false): void => {
      clearDebounceTimer()
      setSelectionState((prev) => (prev.text === '' ? prev : EMPTY_SELECTION))
      if (clearDomSelection && typeof window !== 'undefined') {
        window.getSelection?.()?.removeAllRanges()
      }
    },
    [clearDebounceTimer],
  )

  const isBottomDockContext = useCallback((): boolean => {
    if (lastPointerTypeRef.current === 'touch' || lastPointerTypeRef.current === 'pen') return true
    return typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth <= MOBILE_SELECTION_MAX_WIDTH
  }, [])

  useEffect(() => {
    setPropsOpen(false)
    setRawOpen(false)
    clearSelectionBar(false)
  }, [sessionKey, note?.path, editing, clearSelectionBar])

  useEffect(() => {
    if (!isActiveTab) {
      pointerDownActiveRef.current = false
      clearSelectionBar(false)
    }
  }, [isActiveTab, clearSelectionBar])

  const syncReadingSelection = useCallback((): void => {
    if (!isActiveTab || editing || typeof window === 'undefined') {
      clearSelectionBar(false)
      return
    }
    const container = readerProseRef.current
    if (container === null) return
    const sel = window.getSelection?.()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      clearSelectionBar(false)
      return
    }
    const range = sel.getRangeAt(0)
    const text = container.contains(range.commonAncestorContainer) ? sel.toString().trim() : ''
    if (text === '') {
      clearSelectionBar(false)
      return
    }
    const placement: SelectionAskBarPlacement = isBottomDockContext() ? 'bottom-dock' : 'floating'
    const rect = range.getBoundingClientRect?.()
    const anchorRect: SelectionAnchorRect | null =
      placement === 'floating' &&
      rect !== undefined &&
      (rect.top !== 0 || rect.left !== 0 || rect.width !== 0 || rect.bottom !== 0)
        ? { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height }
        : null
    setSelectionState({ text, anchorRect, placement })
  }, [clearSelectionBar, editing, isActiveTab, isBottomDockContext])

  useEffect(() => {
    if (!isActiveTab || editing || typeof document === 'undefined') return
    const handleSelectionChange = (): void => {
      if (isBottomDockContext()) {
        const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          clearSelectionBar(false)
          return
        }
        clearDebounceTimer()
        touchDebounceTimerRef.current = setTimeout(() => {
          touchDebounceTimerRef.current = null
          syncReadingSelection()
        }, TOUCH_SELECTION_DEBOUNCE_MS)
        return
      }
      if (!pointerDownActiveRef.current) syncReadingSelection()
    }
    const handleWindowPointerUp = (): void => {
      if (!pointerDownActiveRef.current) return
      pointerDownActiveRef.current = false
      if (!isBottomDockContext()) syncReadingSelection()
    }
    document.addEventListener('selectionchange', handleSelectionChange)
    window.addEventListener('pointerup', handleWindowPointerUp)
    return () => {
      clearDebounceTimer()
      document.removeEventListener('selectionchange', handleSelectionChange)
      window.removeEventListener('pointerup', handleWindowPointerUp)
    }
  }, [clearDebounceTimer, clearSelectionBar, editing, isActiveTab, isBottomDockContext, syncReadingSelection])

  useEffect(() => {
    if (!isActiveTab || editing) return
    const scrollTarget = scrollContainerRef?.current
    if (!scrollTarget) return
    scrollTarget.addEventListener('scroll', clearFloatingSelection, { passive: true })
    return () => {
      scrollTarget.removeEventListener('scroll', clearFloatingSelection)
    }
  }, [clearFloatingSelection, editing, isActiveTab, scrollContainerRef])

  const handleProsePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>): void => {
      const pointerType =
        event.pointerType === 'touch' || event.pointerType === 'pen' ? event.pointerType : 'mouse'
      lastPointerTypeRef.current = pointerType
      if (pointerType === 'mouse' && event.button === 0) {
        pointerDownActiveRef.current = true
        clearFloatingSelection()
      }
    },
    [clearFloatingSelection],
  )

  const handleProsePointerUp = useCallback((): void => {
    pointerDownActiveRef.current = false
    if (!isBottomDockContext()) syncReadingSelection()
  }, [isBottomDockContext, syncReadingSelection])

  const handleProseDoubleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      if (editing || onDoubleClickParagraph === undefined || lastPointerTypeRef.current !== 'mouse') return
      const target = event.target
      if (
        !(target instanceof Element) ||
        target.closest(PROSE_DBLCLICK_IGNORE_SELECTOR) !== null ||
        target.closest(PROSE_DBLCLICK_SELECTOR) === null
      ) {
        return
      }
      clearSelectionBar(false)
      onDoubleClickParagraph()
    },
    [clearSelectionBar, editing, onDoubleClickParagraph],
  )

  const noteSegments = useMemo(
    () => (note !== undefined ? splitNoteSegments(note.content) : undefined),
    [note],
  )

  const attachmentLinks = useMemo(() => {
    if (note === undefined || noteSegments === undefined) return []
    const combined =
      noteSegments.rawRecord !== undefined && noteSegments.rawRecord !== ''
        ? `${noteSegments.body}\n\n${noteSegments.rawRecord}`
        : noteSegments.body
    return extractNoteAssetLinks(note.path, combined)
  }, [note, noteSegments])

  if (loading && note === undefined) {
    return (
      <div className="notes-surface-state">
        <LoadingState label={t(NOTES_COPY.loadingNote)} />
      </div>
    )
  }

  if (error !== undefined && note === undefined) {
    return (
      <div className="notes-surface-state">
        <Callout tone="err">
          <Stack gap="xs" align="start">
            <div className="break-word">{error}</div>
            <Stack direction="horizontal" gap="xs" wrap>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRetryRead}>
                {t(NOTES_COPY.retry)}
              </Button>
              {onCloseTab !== undefined ? (
                <Button variant="secondary" size="xs" icon="x" onClick={onCloseTab}>
                  {t(NOTES_COPY.closeTab)}
                </Button>
              ) : null}
            </Stack>
          </Stack>
        </Callout>
      </div>
    )
  }

  if (note === undefined) return null

  if (editing) {
    return (
      <div className="notes-editor-wrap flex-col w-full min-w-0">
        {saveConflict ? (
          <Callout tone="warn" title={t(NOTES_COPY.saveConflictTitle)}>
            <Stack gap="xs" align="start">
              <div>{t(NOTES_COPY.saveConflictBody)}</div>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onReloadFromDisk}>
                {t(NOTES_COPY.reloadFromDisk)}
              </Button>
            </Stack>
          </Callout>
        ) : null}
        {saveError !== undefined ? (
          <Callout tone="err">
            <Stack gap="xs" align="start">
              <div className="break-word">{saveError}</div>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onSave}>
                {t(NOTES_COPY.retrySave)}
              </Button>
            </Stack>
          </Callout>
        ) : null}
        <NoteWysiwygEditor
          key={mountId ?? sessionKey ?? note.path}
          vaultId={vaultId}
          notePath={notePath}
          noteTitle={note.title}
          draftTitle={draftTitle}
          titleError={titleError}
          renamingTitle={renamingTitle}
          originalContent={note.content}
          draftContent={draftContent}
          saving={saving}
          isDirty={isDirty}
          reloadSeq={reloadSeq}
          initialFocus={initialFocus}
          portalContainer={portalContainer}
          onTitleDraftChange={onTitleDraftChange}
          onCommitTitleRename={onCommitTitleRename}
          onDraftChange={onDraftChange}
          onSave={onSave}
          onCompleteEdit={onCompleteEdit}
          onLinkClick={onLinkClick}
          resolveImageSrc={resolveImage}
          onUploadAsset={onUploadAsset}
          onStageRemoveAsset={onStageRemoveAsset}
          onSearchNotes={onSearchNotes}
          onRewriteSelection={onRewriteSelection}
          loader={editorLoader}
        />
      </div>
    )
  }

  const noteBody = noteSegments?.body ?? ''
  const noteRawRecord = noteSegments?.rawRecord
  const extraFields = note.extraFields

  return (
    <div className="notes-reader-wrap flex-col w-full min-w-0">
      <div
        ref={readerProseRef}
        className="notes-reader-prose-host min-w-0"
        onPointerDown={handleProsePointerDown}
        onPointerUp={handleProsePointerUp}
        onMouseUp={handleProsePointerUp}
        onDoubleClick={handleProseDoubleClick}
      >
        {noteBody.trim() === '' ? (
          <EmptyState compact title={t(NOTES_COPY.emptyBody)} />
        ) : (
          <MarkdownView
            text={noteBody}
            className="notes-markdown-body"
            onLinkClick={onLinkClick}
            resolveImage={resolveImage}
          />
        )}
      </div>

      {onAskSelection !== undefined ? (
        <SelectionAskBar
          open={selectionState.text !== ''}
          selectionText={selectionState.text}
          placement={selectionState.placement}
          anchorRect={selectionState.anchorRect}
          locale={locale}
          onAskSelection={(selected) => {
            clearSelectionBar(false)
            onAskSelection(selected)
          }}
          onDismiss={() => clearSelectionBar(true)}
        />
      ) : null}

      {extraFields !== undefined && extraFields.length > 0 ? (
        <div className="notes-extra-meta flex-col gap-2 divider-t">
          <button
            type="button"
            className="notes-extra-meta-toggle"
            aria-expanded={propsOpen}
            onClick={() => setPropsOpen((open) => !open)}
          >
            <HelmxIcon name={propsOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>{notesPropertiesToggleLabel(extraFields.length, locale)}</span>
          </button>
          {propsOpen ? (
            <div className="notes-extra-meta-panel">
              <KvGrid
                className="notes-extra-meta-grid"
                items={extraFields.map((field) => ({
                  key: <span className="notes-extra-meta-key mono text-muted">{field.key}</span>,
                  value:
                    field.items !== undefined ? (
                      field.items.length > 0 ? (
                        <div className="notes-extra-meta-tags flex-row flex-wrap gap-1">
                          {field.items.map((item, idx) => (
                            <Badge key={`${field.key}:${idx}:${item}`} tone="neutral">
                              {item}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        <span className="notes-extra-meta-empty text-muted">--</span>
                      )
                    ) : field.value !== undefined && field.value.includes('\n') ? (
                      <pre className="notes-extra-meta-block mono selectable">{field.value}</pre>
                    ) : field.value !== undefined && field.value !== '' ? (
                      <span className="notes-extra-meta-scalar selectable">{field.value}</span>
                    ) : (
                      <span className="notes-extra-meta-empty text-muted">--</span>
                    ),
                }))}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {noteRawRecord !== undefined && noteRawRecord !== '' ? (
        <div className="notes-raw-record flex-col gap-2 divider-t">
          <button
            type="button"
            className="notes-raw-record-toggle"
            aria-expanded={rawOpen}
            onClick={() => setRawOpen((open) => !open)}
          >
            <HelmxIcon name={rawOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>{t(NOTES_COPY.rawRecordHeading)}</span>
          </button>
          {rawOpen ? (
            <div className="notes-raw-record-body">
              <MarkdownView
                text={noteRawRecord}
                className="notes-markdown-body"
                onLinkClick={onLinkClick}
                resolveImage={resolveImage}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <NoteAttachmentsStrip mode="read" locale={locale} items={attachmentLinks} onDownload={onDownloadAsset} />

      {onOpenNoteTarget !== undefined && (note.backlinks?.length ?? 0) > 0 ? (
        <NoteBacklinksSection
          locale={locale}
          backlinks={note.backlinks ?? []}
          vaultLabels={vaultLabels}
          currentVaultId={vaultId}
          onOpenNote={onOpenNoteTarget}
        />
      ) : null}
    </div>
  )
}
