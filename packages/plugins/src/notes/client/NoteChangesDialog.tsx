import { useMemo, useState, type ReactNode } from 'react'
import { Button, Callout, DiffView, EmptyState, LoadingState, ModalDialog, PaneToolbar, SegmentedControl, buildTextDiffHunks } from '@helmx/ui'
import { usePluginTranslator, usePluginQuery } from '@helmx/plugin-client'
import { vaultActionParam, type NoteReadResult } from './models.ts'
import { NOTES_COPY } from './copy.ts'

export function NoteChangesDialog({ base, note, vaultId, draft, onClose, onReload, onKeepDraft }: {
  base: string
  note: NoteReadResult
  vaultId: string
  draft?: string
  onClose: () => void
  onReload?: () => void
  onKeepDraft?: (diskSha256: string) => void
}): ReactNode {
  const t = usePluginTranslator()
  const remote = usePluginQuery<NoteReadResult>('read', { ...vaultActionParam(vaultId), path: note.path }, {
    enabled: draft !== undefined, revision: note.sha256,
  })
  // Overwrites are only allowed against the disk version actually shown in this dialog.
  const disk = draft === undefined ? note : remote.ready ? remote.data : undefined
  const error = remote.error
  const [side, setSide] = useState<'disk' | 'draft'>('disk')
  const compared = side === 'draft' ? draft : disk?.content
  const diff = useMemo(() => compared === undefined ? null : buildTextDiffHunks(base, compared, { contextLines: 3 }), [base, compared])
  const title = t(draft === undefined ? NOTES_COPY.externalChanges : NOTES_COPY.compareDraft)
  const sha256 = disk?.sha256
  return (
    <ModalDialog open onClose={onClose} size="lg" title={title}
      toolbar={draft !== undefined ? <PaneToolbar surface="transparent" border="none" start={
        <SegmentedControl value={side} size="sm" aria-label={title}
          items={[{ value: 'disk', label: t(NOTES_COPY.diskVersion) }, { value: 'draft', label: t(NOTES_COPY.myDraft) }]}
          onValueChange={(value) => { if (value === 'disk' || value === 'draft') setSide(value) }} />
      } actions={<>
        {onReload ? <Button size="sm" onClick={onReload}>{t(NOTES_COPY.reloadFromDisk)}</Button> : null}
        {onKeepDraft && sha256 ? <Button size="sm" onClick={() => onKeepDraft(sha256)}>{t(NOTES_COPY.overwriteSave)}</Button> : null}
      </>} /> : undefined}>
      {compared === undefined ? (error ? <Callout tone="err">{error}</Callout> : <LoadingState label={t(NOTES_COPY.loadingNote)} />)
        : diff?.changed ? <DiffView hunks={diff.hunks} wrapLines resetKey={side} ariaLabel={title} />
        : <EmptyState compact title={t(NOTES_COPY.noBodyChanges)} />}
    </ModalDialog>
  )
}
