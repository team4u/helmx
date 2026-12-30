/**
 * Shared reading & editing surface for a single Vault Markdown note (`NoteBodySurface`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, Callout, LoadingState, SelectionAskBar, Stack, useSelectionAsk,
  type MarkdownEditorHandle, type SelectionTextAction,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { NoteReaderPaneProps } from './NoteReaderPane.tsx'
import type { NoteTabSession } from './models.ts'
import { extractNoteAssetReferences } from './asset-cache.ts'
import { NoteAttachmentsStrip } from './NoteAttachmentsStrip.tsx'
import { NoteBacklinksSection } from './NoteBacklinksSection.tsx'
import { NoteWysiwygEditor } from './NoteWysiwygEditor.tsx'
import { NoteChangesDialog } from './NoteChangesDialog.tsx'
import { NoteDocument } from './NoteDocument.tsx'
import { NoteMarkdownView } from './NoteMarkdownView.tsx'
import { NOTES_COPY } from './copy.ts'

export function NoteBodySurface({ model, session, textActions, onBodyEditorReady, portalContainer, showExternalChanges, onCloseExternalChanges }: NoteReaderPaneProps & {
  session: NoteTabSession
  textActions: readonly SelectionTextAction[]
  onBodyEditorReady: (editor: MarkdownEditorHandle) => void
}): ReactNode {
  const { store, locale, hostTabActive: isActiveTab, vaultLabels } = model
  const { key, vaultId, note, loading, error, editing, draftContent, saveConflict, saveError, previousDiskContent } = session
  const onReloadFromDisk = () => store.requestReloadNote(key)
  const t = usePluginTranslator()
  const readerProseRef = useRef<HTMLDivElement | null>(null)
  const selectionAsk = useSelectionAsk({
    containerRef: readerProseRef,
    enabled: isActiveTab && !editing,
  })
  useEffect(() => { selectionAsk.clear(false) }, [key, note?.path, selectionAsk.clear])

  const [compareOpen, setCompareOpen] = useState(false)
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
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={() => store.reloadNote(key)}>{t(NOTES_COPY.retry)}</Button>
              <Button variant="secondary" size="xs" icon="x" onClick={store.requestCloseTab}>{t(NOTES_COPY.closeTab)}</Button>
            </Stack>
          </Stack>
        </Callout>
      </div>
    )
  }
  if (note === undefined) return null

  if (editing) {
    const loadingContent = isActiveTab && draftContent.trim() !== '' && session.initialEditFocus !== 'title' ? (
      <div className="notes-hydrating-preview" inert aria-hidden="true">
        <NoteMarkdownView text={draftContent} resolveImage={store.getResolveImageForNote(key)} />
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
                <Button variant="secondary" size="xs" icon="git-compare" onClick={() => setCompareOpen(true)}>{t(NOTES_COPY.compareDraft)}</Button>
              </Stack>
            </Stack>
          </Callout>
        ) : null}
        {saveError !== undefined ? (
          <Callout tone="err">
            <Stack gap="xs" align="start">
              <div className="break-word">{saveError}</div>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={() => void store.saveEdit(key)}>{t(NOTES_COPY.retrySave)}</Button>
            </Stack>
          </Callout>
        ) : null}
        {compareOpen ? <NoteChangesDialog base={note.content} draft={draftContent} note={note} vaultId={vaultId}
          onClose={() => setCompareOpen(false)} onReload={() => { setCompareOpen(false); onReloadFromDisk() }}
          onKeepDraft={(sha) => { setCompareOpen(false); void store.overwriteSave(key, sha) }} /> : null}
        <NoteWysiwygEditor textActions={textActions} key={session.mountId} session={session} note={note} store={store} editorRef={model.editorRef}
          isActiveTab={isActiveTab} onBodyEditorReady={onBodyEditorReady} loader={model.editorLoader} loadingContent={loadingContent} />
      </div>
    )
  }

  return (
    <div className="notes-reader-wrap flex-col w-full min-w-0">
      {showExternalChanges && previousDiskContent !== undefined ? (
        <NoteChangesDialog base={previousDiskContent} note={note} vaultId={vaultId} onClose={onCloseExternalChanges} />
      ) : null}
      <div ref={readerProseRef} className="notes-reader-prose-host min-w-0" {...selectionAsk.containerProps}>
        <NoteDocument key={`${vaultId}:${note.path}`} note={note} session={session} model={model} rootRef={readerProseRef} portalContainer={portalContainer} />
      </div>
      <SelectionAskBar
        open={selectionAsk.open} selectionText={selectionAsk.text} placement={selectionAsk.placement}
        selectionRange={selectionAsk.range} textActions={textActions}
        anchorRect={selectionAsk.anchorRect} locale={locale} askTitle={`${t(NOTES_COPY.askAi)} (A)`} active={isActiveTab}
        onAskSelection={(selected) => { selectionAsk.clear(true); void store.askAiForSelection(key, selected) }}
        onDismiss={() => selectionAsk.clear(true)}
      />
      <NoteAttachmentsStrip mode="read" locale={locale} items={attachmentLinks} onDownload={(path, name) => store.downloadAsset(path, name, vaultId)} />
      {note.backlinks?.length ? (
        <NoteBacklinksSection locale={locale} backlinks={note.backlinks} vaultLabels={vaultLabels}
          currentVaultId={vaultId} onOpenNote={store.openNoteTarget} />
      ) : null}
    </div>
  )
}
