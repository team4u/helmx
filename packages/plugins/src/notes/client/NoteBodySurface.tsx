/**
 * Shared reading & editing surface for a single Vault Markdown note (`NoteBodySurface`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, Callout, LoadingState, SelectionAskBar, Stack, useSelectionAsk,
  type MarkdownEditorLoader,
} from '@helmx/ui'
import { usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { NOTES_DEFAULT_VAULT_ID, type NoteLinkTarget, type NoteReadResult } from './models.ts'
import { extractNoteAssetReferences } from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { NoteBacklinksSection } from './NoteBacklinksSection.tsx'
import { NoteWysiwygEditor, type NoteWysiwygEditorProps } from './NoteWysiwygEditor.tsx'
import { NoteChangesDialog } from './NoteChangesDialog.tsx'
import type { NotePreviewResources } from './NoteInternalLinkPreview.tsx'
import { NoteDocument } from './NoteDocument.tsx'
import { NoteMarkdownView } from './NoteMarkdownView.tsx'
import { NOTES_COPY } from './copy.ts'

export interface NoteBodySurfaceProps extends Omit<NoteWysiwygEditorProps,
  'noteTitle' | 'originalContent' | 'onLinkClick' | 'resolveImageSrc' | 'onReadLinkNote' | 'loader' | 'loadingContent'> {
  locale: HelmxLocale
  vaultLabels?: Readonly<Record<string, string>>
  notePath: string
  anchor?: string
  revision?: string
  anchorRequest?: number
  mountId?: string
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  saveConflict: boolean
  previousDiskContent?: string
  showExternalChanges?: boolean
  onCloseExternalChanges?: () => void
  saveError: string | undefined
  onOverwriteSave?: (comparedSha256: string) => void
  onRetryRead: () => void
  onCloseTab?: () => void
  onReloadFromDisk: () => void
  onLinkClick: NonNullable<MarkdownViewProps['onLinkClick']>
  onOpenNoteTarget?: (vaultId: string, relPath: string, anchor?: string, revision?: string) => void
  previewResources?: NotePreviewResources
  readNotePreview?: (target: NoteLinkTarget) => Promise<NoteReadResult>
  onCopySection?: (anchor: string) => void
  resolveImage?: MarkdownViewProps['resolveImage']
  onDownloadAsset?: (assetPath: string, filename?: string) => Promise<void>
  editorLoader?: MarkdownEditorLoader
}

export function NoteBodySurface(props: NoteBodySurfaceProps): ReactNode {
  const {
    locale, vaultId = NOTES_DEFAULT_VAULT_ID, vaultLabels, notePath, sessionKey, mountId,
    note, loading, error, editing, isActiveTab = true, draftContent, saveConflict, saveError,
    initialFocus = null, portalContainer, onSave, onOverwriteSave, onRetryRead, onCloseTab,
    onReloadFromDisk, onLinkClick, onOpenNoteTarget, onAskSelection, resolveImage, onDownloadAsset,
    editorLoader, anchor, revision, anchorRequest, readNotePreview, previewResources, onCopySection,
    previousDiskContent, showExternalChanges, onCloseExternalChanges, ...editor
  } = props

  const t = usePluginTranslator()
  const readerProseRef = useRef<HTMLDivElement | null>(null)
  const selectionAsk = useSelectionAsk({
    containerRef: readerProseRef,
    enabled: isActiveTab && !editing && onAskSelection !== undefined,
  })
  useEffect(() => { selectionAsk.clear(false) }, [sessionKey, note?.path, selectionAsk.clear])

  const [compareOpen, setCompareOpen] = useState(false)
  const [comparison, setComparison] = useState<{ disk?: NoteReadResult; error?: string }>({})
  useEffect(() => {
    if (!compareOpen || !note || !readNotePreview) return
    let active = true
    setComparison({})
    void readNotePreview({ vaultId, relPath: note.path }).then(
      (disk) => { if (active) setComparison({ disk }) },
      (error: unknown) => { if (active) setComparison({ error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { active = false }
  }, [compareOpen, note?.path, note?.sha256, vaultId, readNotePreview])
  useEffect(() => { if (!saveConflict || !isActiveTab) setCompareOpen(false) }, [saveConflict, isActiveTab])

  const attachmentLinks = useMemo(
    () => (note !== undefined ? extractNoteAssetReferences(note.path, note.content) : []),
    [note],
  )

  if (loading && note === undefined) {
    return <div className="notes-surface-state"><LoadingState label={t(NOTES_COPY.loadingNote)} /></div>
  }
  if (error !== undefined && note === undefined) {
    return (
      <div className="notes-surface-state">
        <Callout tone="err">
          <Stack gap="xs" align="start">
            <div className="break-word">{error}</div>
            <Stack direction="horizontal" gap="xs" wrap>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRetryRead}>{t(NOTES_COPY.retry)}</Button>
              {onCloseTab !== undefined ? <Button variant="secondary" size="xs" icon="x" onClick={onCloseTab}>{t(NOTES_COPY.closeTab)}</Button> : null}
            </Stack>
          </Stack>
        </Callout>
      </div>
    )
  }
  if (note === undefined) return null

  if (editing) {
    const loadingContent = isActiveTab && draftContent.trim() !== '' && initialFocus !== 'title' ? (
      <div className="notes-hydrating-preview" inert aria-hidden="true">
        <NoteMarkdownView text={draftContent} resolveImage={resolveImage} />
      </div>
    ) : undefined
    return (
      <div className="notes-editor-wrap flex-col w-full min-w-0">
        {saveConflict ? (
          <Callout tone="warn" title={t(NOTES_COPY.saveConflictTitle)}>
            <Stack gap="xs" align="start">
              <div>{t(NOTES_COPY.saveConflictBody)}</div>
              <Stack direction="horizontal" gap="xs" wrap>
                <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onReloadFromDisk}>{t(NOTES_COPY.reloadFromDisk)}</Button>
                {readNotePreview ? <Button variant="secondary" size="xs" icon="git-compare" onClick={() => setCompareOpen(true)}>{t(NOTES_COPY.compareDraft)}</Button> : null}
              </Stack>
            </Stack>
          </Callout>
        ) : null}
        {saveError !== undefined ? (
          <Callout tone="err">
            <Stack gap="xs" align="start">
              <div className="break-word">{saveError}</div>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onSave}>{t(NOTES_COPY.retrySave)}</Button>
            </Stack>
          </Callout>
        ) : null}
        {compareOpen ? <NoteChangesDialog base={note.content} draft={draftContent} disk={comparison.disk} error={comparison.error}
          onClose={() => setCompareOpen(false)} onReload={() => { setCompareOpen(false); onReloadFromDisk() }}
          onKeepDraft={onOverwriteSave ? (sha) => { setCompareOpen(false); onOverwriteSave(sha) } : undefined} /> : null}
        <NoteWysiwygEditor
          key={mountId ?? sessionKey ?? note.path}
          {...editor}
          vaultId={vaultId} notePath={notePath} sessionKey={sessionKey} noteTitle={note.title} originalContent={note.content}
          draftContent={draftContent} isActiveTab={isActiveTab} initialFocus={initialFocus} portalContainer={portalContainer}
          onSave={onSave} onAskSelection={onAskSelection} onLinkClick={onLinkClick} resolveImageSrc={resolveImage}
          onReadLinkNote={readNotePreview}
          loader={editorLoader}
          loadingContent={loadingContent}
        />
      </div>
    )
  }

  return (
    <div className="notes-reader-wrap flex-col w-full min-w-0">
      {showExternalChanges && previousDiskContent !== undefined && onCloseExternalChanges ? (
        <NoteChangesDialog base={previousDiskContent} disk={note} onClose={onCloseExternalChanges} />
      ) : null}
      <div ref={readerProseRef} className="notes-reader-prose-host min-w-0" {...selectionAsk.containerProps}>
        <NoteDocument key={`${vaultId}:${note.path}`} note={note} vaultId={vaultId} active={isActiveTab} rootRef={readerProseRef}
          anchor={anchor} revision={revision} anchorRequest={anchorRequest} onLinkClick={onLinkClick} resolveImage={resolveImage}
          readNotePreview={readNotePreview} previewResources={previewResources} onCopySection={onCopySection} portalContainer={portalContainer} />
      </div>
      {onAskSelection !== undefined ? (
        <SelectionAskBar
          open={selectionAsk.open} selectionText={selectionAsk.text} placement={selectionAsk.placement}
          anchorRect={selectionAsk.anchorRect} locale={locale} askTitle={`${t(NOTES_COPY.askAi)} (A)`} active={isActiveTab}
          onAskSelection={(selected) => { selectionAsk.clear(true); onAskSelection(selected) }}
          onDismiss={() => selectionAsk.clear(true)}
        />
      ) : null}
      <NoteAttachmentsStrip mode="read" locale={locale} items={attachmentLinks} onDownload={onDownloadAsset} />
      {onOpenNoteTarget !== undefined && (note.backlinks?.length ?? 0) > 0 ? (
        <NoteBacklinksSection
          locale={locale} backlinks={note.backlinks ?? []} vaultLabels={vaultLabels}
          currentVaultId={vaultId} onOpenNote={onOpenNoteTarget}
        />
      ) : null}
    </div>
  )
}
