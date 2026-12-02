/**
 * Shared reading & lightweight editing surface for a single Vault Markdown note
 * (`NoteBodySurface`), reused by both the Captures `DetailDrawer` and the Docs
 * `MasterDetail` right pane.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  Button,
  Callout,
  EmptyState,
  HelmxIcon,
  Kbd,
  LoadingState,
  Stack,
  Textarea,
} from '@helmx/ui'
import { MarkdownView, usePluginTranslator } from '@helmx/plugin-client'
import type { NoteReadResult } from './models.ts'
import { NOTES_COPY } from './copy.ts'

export interface NoteBodySurfaceProps {
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  onDraftChange: (value: string) => void
  onSave: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
}

export function NoteBodySurface({
  note,
  loading,
  error,
  editing,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  onDraftChange,
  onSave,
  onRetryRead,
  onReloadFromDisk,
  onLinkClick,
}: NoteBodySurfaceProps): ReactNode {
  const t = usePluginTranslator()
  const [rawOpen, setRawOpen] = useState(false)

  useEffect(() => {
    setRawOpen(false)
  }, [note?.path])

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
    const handleEditorKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (isDirty && !saving) {
          onSave()
        }
      }
    }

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
            <span className="break-word">{saveError}</span>
          </Callout>
        ) : null}
        <Textarea
          mono
          className="notes-editor-textarea"
          aria-label={t(NOTES_COPY.editorLabel)}
          value={draftContent}
          disabled={saving}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={handleEditorKeyDown}
        />
        <div className="notes-editor-hint">
          <Kbd size="sm">Cmd/Ctrl+S</Kbd>
          <span>{t(NOTES_COPY.shortcutSaveHint)}</span>
          {isDirty ? <span className="notes-dirty-indicator">{t(NOTES_COPY.unsavedChanges)}</span> : null}
        </div>
      </div>
    )
  }

  return (
    <div className="notes-reader-wrap">
      {note.body !== '' ? (
        <MarkdownView
          text={note.body}
          className="notes-markdown-body"
          onLinkClick={onLinkClick}
        />
      ) : (
        <EmptyState compact title={t(NOTES_COPY.emptyBody)} />
      )}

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
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
