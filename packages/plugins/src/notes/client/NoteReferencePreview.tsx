import { useMemo, type ReactNode } from 'react'
import type { ReferencePreviewSlotProps } from '@helmx/protocol/browser'
import { parseNavigationTarget, useConversationPreview, usePluginContext, usePluginQuery, usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import { Button, Callout, EmptyState, LoadingState, PaneToolbar, Stack } from '@helmx/ui'
import { NOTES_DEFAULT_VAULT_ID, noteLineAnchor, withNoteBinding, withNoteSource } from '../navigation.js'
import { readNoteReference } from '../reference.js'
import { downloadVaultAsset, resolveRelativeAssetPath, VaultAssetBlobCache } from './asset-cache.ts'
import { NOTES_COPY, notesAssetDownloadFailed } from './copy.ts'
import { buildClientNoteDeepLinkTarget, resolveNoteLink, vaultActionParam, type NoteLinkTarget, type NoteReadResult } from './models.ts'
import { NoteMarkdownView } from './NoteMarkdownView.tsx'

export function NoteReferencePreview({ reference, onClose, onOpenInWorkbench }: ReferencePreviewSlotProps): ReactNode {
  const preview = useConversationPreview()
  const { conversationId, fetchRoute, locale, notify, openScreen } = usePluginContext()
  const t = usePluginTranslator()
  const location = readNoteReference(reference)
  const range = location?.lineRange
  const query = usePluginQuery<NoteReadResult>('read_text', location ? {
    ...vaultActionParam(location.vaultId), path: location.relPath,
    expectedBindingId: location.bindingId,
    ...(range && { offset: range.startLine, limit: range.endLine - range.startLine + 1 }),
  } : {}, { enabled: location !== null, revision: location?.expectedRevision })
  const images = useMemo(() => new VaultAssetBlobCache(fetchRoute, { maxIdleEntries: 0 }), [fetchRoute])

  if (!location) return <Callout tone="err">{t(NOTES_COPY.invalidReference)}</Callout>
  if (query.error !== undefined) return <Callout tone="err">{query.error}</Callout>
  if (!query.ready || !query.data) return <LoadingState label={t(NOTES_COPY.loadingNote)} />

  const note = query.data
  const { vaultId, relPath, expectedRevision, bindingId } = location
  if (note.vault !== vaultId || note.path !== relPath || note.nodeId !== location.nodeId || note.bindingId !== bindingId) {
    return <Callout tone="err">{t(NOTES_COPY.invalidReference)}</Callout>
  }
  const stale = (expectedRevision !== undefined && expectedRevision !== note.sha256) ||
    (range !== undefined && (note.startLine !== range.startLine || note.endLine !== range.endLine))

  const openNote = ({ relPath, vaultId, anchor, revision }: NoteLinkTarget): void => {
    const target = buildClientNoteDeepLinkTarget(relPath, vaultId, anchor, revision)
    const bound = vaultId === location.vaultId ? withNoteBinding(target, bindingId) : target
    onClose(() => openScreen(withNoteSource(bound, conversationId), { tabMode: 'pinned' }))
  }
  const assetPath = (href: string) => resolveRelativeAssetPath(relPath, href, { allowAnyVaultFolder: vaultId !== NOTES_DEFAULT_VAULT_ID })
  const onLinkClick: NonNullable<MarkdownViewProps['onLinkClick']> = async (href, event) => {
    if (event.currentTarget.matches('[data-footnote-ref], [data-footnote-backref]')) return
    const target = parseNavigationTarget(href)
    if (target?.kind === 'conversation') {
      event.preventDefault()
      onClose(() => {
        if (event.metaKey || event.ctrlKey) openScreen(href, { tabMode: 'pinned', history: 'push' })
        else preview(target.conversationId, target.entryId)
      })
      return
    }
    const link = resolveNoteLink(location, href)
    if (link) {
      event.preventDefault()
      openNote(link)
      return
    }
    const path = assetPath(href)
    if (!path) return
    event.preventDefault()
    try {
      await downloadVaultAsset(fetchRoute, path, undefined, vaultId)
    } catch (error) {
      notify(notesAssetDownloadFailed(error, locale), 'error')
    }
  }

  const openLabel = t(NOTES_COPY.openPreviewedNote)
  const workbenchLabel = t(NOTES_COPY.openInRightSplit)
  return <Stack gap="sm">
    <PaneToolbar label={t(NOTES_COPY.noteActions)} surface="transparent" border="none" actions={<>
      <Button size="sm" icon="arrow-up-right" aria-label={openLabel} title={openLabel} onClick={() => openNote({
        vaultId, relPath, ...(!stale && range && { anchor: noteLineAnchor(range.startLine, range.endLine), revision: note.sha256 }),
      })}><span className="pane-action-label">{openLabel}</span></Button>
      {onOpenInWorkbench ? <Button size="sm" icon="columns" aria-label={workbenchLabel} title={workbenchLabel} onClick={onOpenInWorkbench}><span className="pane-action-label">{workbenchLabel}</span></Button> : null}
    </>} />
    {stale ? <Callout tone="warn">{t(NOTES_COPY.noAnchor)}</Callout>
      : note.content.trim() ? <NoteMarkdownView key={`${reference.id}:${note.sha256}`} text={note.content} onLinkClick={onLinkClick} resolveImage={async (src, signal) => {
        const path = assetPath(src)
        const image = path ? await images.acquire(path, signal, vaultId) : null
        return image ? { url: image.url, mime: image.mime, dispose: image.release } : null
      }} /> : <EmptyState compact title={t(NOTES_COPY.emptyBody)} />}
  </Stack>
}
