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
import { NOTES_DEFAULT_VAULT_ID, stripLeadingDuplicateH1, type NoteReadResult } from './models.ts'
import { extractNoteAssetLinks, type UploadedVaultAsset } from './asset-cache.ts'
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

export interface NoteBodySurfaceProps {
  locale: HelmxLocale
  vaultId?: string
  vaultLabels?: Readonly<Record<string, string>>
  notePath: string
  sessionKey?: string
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  isActiveTab?: boolean
  scrollContainerRef?: RefObject<HTMLElement | null>
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onDraftChange: (value: string) => void
  onSave: () => void
  onCompleteEdit?: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  onOpenNoteTarget?: (vaultId: string, relPath: string) => void
  onAskSelection?: (selectionText: string) => void
  onCopySelectionQuote?: (selectionText: string) => void
  onDoubleClickParagraph?: () => void
  onSearchNotes?: (query: string) => Promise<NoteLinkCompleterItem[]>
  onRewriteSelection?: (request: NoteRewriteRequest) => Promise<string>
  resolveImage?: MarkdownViewProps['resolveImage']
  onDownloadAsset?: (assetPath: string, filename?: string) => Promise<void>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  onStageRemoveAsset?: (assetPath: string) => void
  registerEditorCleanup?: (cleanup: (() => void) | null) => void
  editorLoader?: MarkdownEditorLoader
}

export function NoteBodySurface({
  locale,
  vaultId = NOTES_DEFAULT_VAULT_ID,
  vaultLabels,
  notePath,
  sessionKey,
  note,
  loading,
  error,
  editing,
  isActiveTab = true,
  scrollContainerRef,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  reloadSeq = 0,
  initialFocus = null,
  portalContainer,
  onDraftChange,
  onSave,
  onCompleteEdit,
  onRetryRead,
  onReloadFromDisk,
  onLinkClick,
  onOpenNoteTarget,
  onAskSelection,
  onCopySelectionQuote,
  onDoubleClickParagraph,
  onSearchNotes,
  onRewriteSelection,
  resolveImage,
  onDownloadAsset,
  onUploadAsset,
  onStageRemoveAsset,
  registerEditorCleanup,
  editorLoader,
}: NoteBodySurfaceProps): ReactNode {
  const t = usePluginTranslator()
  const [propsOpen, setPropsOpen] = useState(false)
  const [rawOpen, setRawOpen] = useState(false)
  const [selectionState, setSelectionState] = useState<{
    text: string
    anchorRect: SelectionAnchorRect | null
    placement: SelectionAskBarPlacement
  }>({ text: '', anchorRect: null, placement: 'floating' })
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

  const clearSelectionBar = useCallback(
    (clearDomSelection = false): void => {
      clearDebounceTimer()
      setSelectionState((prev) =>
        prev.text === '' ? prev : { text: '', anchorRect: null, placement: 'floating' },
      )
      if (clearDomSelection && typeof window !== 'undefined') {
        window.getSelection?.()?.removeAllRanges()
      }
    },
    [clearDebounceTimer],
  )

  const isBottomDockContext = useCallback((): boolean => {
    if (lastPointerTypeRef.current === 'touch' || lastPointerTypeRef.current === 'pen') {
      return true
    }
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
    if (sel === null || sel === undefined || sel.isCollapsed || sel.rangeCount === 0) {
      clearSelectionBar(false)
      return
    }
    const range = sel.getRangeAt(0)
    if (!container.contains(range.commonAncestorContainer)) {
      clearSelectionBar(false)
      return
    }
    const text = sel.toString().trim()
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
        ? {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }
        : null
    setSelectionState({ text, anchorRect, placement })
  }, [clearSelectionBar, editing, isActiveTab, isBottomDockContext])

  useEffect(() => {
    if (!isActiveTab || editing || typeof document === 'undefined') return
    const handleSelectionChange = (): void => {
      if (isBottomDockContext()) {
        const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
        if (sel === null || sel === undefined || sel.isCollapsed || sel.rangeCount === 0) {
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
      if (pointerDownActiveRef.current) {
        return
      }
      syncReadingSelection()
    }
    const handleWindowPointerUp = (): void => {
      if (!pointerDownActiveRef.current) return
      pointerDownActiveRef.current = false
      if (!isBottomDockContext()) {
        syncReadingSelection()
      }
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
    if (scrollTarget === null || scrollTarget === undefined) return
    const handleScroll = (): void => {
      setSelectionState((prev) =>
        prev.text !== '' && prev.placement === 'floating'
          ? { text: '', anchorRect: null, placement: 'floating' }
          : prev,
      )
    }
    scrollTarget.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      scrollTarget.removeEventListener('scroll', handleScroll)
    }
  }, [editing, isActiveTab, scrollContainerRef])

  const handleProsePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>): void => {
      const pointerType =
        event.pointerType === 'touch' || event.pointerType === 'pen' ? event.pointerType : 'mouse'
      lastPointerTypeRef.current = pointerType
      if (pointerType === 'mouse' && event.button === 0) {
        pointerDownActiveRef.current = true
        setSelectionState((prev) =>
          prev.text !== '' && prev.placement === 'floating'
            ? { text: '', anchorRect: null, placement: 'floating' }
            : prev,
        )
      }
    },
    [],
  )

  const handleProsePointerUp = useCallback((): void => {
    pointerDownActiveRef.current = false
    if (!isBottomDockContext()) {
      syncReadingSelection()
    }
  }, [isBottomDockContext, syncReadingSelection])

  const handleProseDoubleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      if (editing || onDoubleClickParagraph === undefined) return
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(PROSE_DBLCLICK_IGNORE_SELECTOR) !== null) return
      if (target.closest(PROSE_DBLCLICK_SELECTOR) === null) return
      clearSelectionBar(false)
      onDoubleClickParagraph()
    },
    [clearSelectionBar, editing, onDoubleClickParagraph],
  )

  const attachmentLinks = useMemo(() => {
    if (note === undefined) return []
    const combined =
      note.rawRecord !== undefined && note.rawRecord !== ''
        ? `${note.body}\n\n${note.rawRecord}`
        : note.body
    return extractNoteAssetLinks(note.path, combined)
  }, [note])

  const displayBody = useMemo(
    () => (note !== undefined ? stripLeadingDuplicateH1(note.body, note.title) : ''),
    [note],
  )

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
            <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRetryRead}>
              {t(NOTES_COPY.retry)}
            </Button>
          </Stack>
        </Callout>
      </div>
    )
  }

  if (note === undefined) {
    return null
  }

  if (editing) {
    return (
      <div className="notes-editor-wrap">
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
          key={sessionKey ?? note.path}
          vaultId={vaultId}
          notePath={notePath}
          noteTitle={note.title}
          originalContent={note.content}
          draftContent={draftContent}
          saving={saving}
          isDirty={isDirty}
          reloadSeq={reloadSeq}
          initialFocus={initialFocus}
          portalContainer={portalContainer}
          onDraftChange={onDraftChange}
          onSave={onSave}
          onCompleteEdit={onCompleteEdit}
          onLinkClick={onLinkClick}
          resolveImageSrc={resolveImage}
          onUploadAsset={onUploadAsset}
          onStageRemoveAsset={onStageRemoveAsset}
          onSearchNotes={onSearchNotes}
          onRewriteSelection={onRewriteSelection}
          registerEditorCleanup={registerEditorCleanup}
          loader={editorLoader}
        />
      </div>
    )
  }

  const hasExtraFields = note.extraFields !== undefined && note.extraFields.length > 0

  return (
    <div className="notes-reader-wrap">
      <div
        ref={readerProseRef}
        className="notes-reader-prose-host"
        onPointerDown={handleProsePointerDown}
        onPointerUp={handleProsePointerUp}
        onMouseUp={handleProsePointerUp}
        onDoubleClick={handleProseDoubleClick}
      >
        {note.body.trim() === '' ? (
          <EmptyState compact title={t(NOTES_COPY.emptyBody)} />
        ) : displayBody !== '' ? (
          <MarkdownView
            text={displayBody}
            className="notes-markdown-body"
            onLinkClick={onLinkClick}
            resolveImage={resolveImage}
          />
        ) : null}
      </div>

      {onAskSelection !== undefined && onCopySelectionQuote !== undefined ? (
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
          onCopyQuote={(selected) => {
            clearSelectionBar(true)
            onCopySelectionQuote(selected)
          }}
          onDismiss={() => clearSelectionBar(true)}
        />
      ) : null}

      {hasExtraFields ? (
        <div className="notes-extra-meta">
          <button
            type="button"
            className="notes-extra-meta-toggle"
            aria-expanded={propsOpen}
            onClick={() => setPropsOpen((open) => !open)}
          >
            <HelmxIcon name={propsOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>{notesPropertiesToggleLabel(note.extraFields!.length, locale)}</span>
          </button>
          {propsOpen ? (
            <div className="notes-extra-meta-panel">
              <KvGrid
                className="notes-extra-meta-grid"
                items={note.extraFields!.map((field) => ({
                  key: <span className="notes-extra-meta-key mono">{field.key}</span>,
                  value:
                    field.items !== undefined ? (
                      field.items.length > 0 ? (
                        <div className="notes-extra-meta-tags">
                          {field.items.map((item, idx) => (
                            <Badge key={`${field.key}:${idx}:${item}`} tone="neutral">
                              {item}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        <span className="notes-extra-meta-empty">--</span>
                      )
                    ) : field.value !== undefined && field.value.includes('\n') ? (
                      <pre className="notes-extra-meta-block mono selectable">{field.value}</pre>
                    ) : field.value !== undefined && field.value !== '' ? (
                      <span className="notes-extra-meta-scalar selectable">{field.value}</span>
                    ) : (
                      <span className="notes-extra-meta-empty">--</span>
                    ),
                }))}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {note.rawRecord !== undefined && note.rawRecord !== '' ? (
        <div className="notes-raw-record">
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
                text={note.rawRecord}
                className="notes-markdown-body"
                onLinkClick={onLinkClick}
                resolveImage={resolveImage}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <NoteAttachmentsStrip
        mode="read"
        locale={locale}
        items={attachmentLinks}
        onDownload={onDownloadAsset}
      />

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
