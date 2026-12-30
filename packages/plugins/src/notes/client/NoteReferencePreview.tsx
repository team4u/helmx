import { useMemo, type ReactNode } from 'react'
import type { ContextReference, ReferencePreviewSlotProps } from '@helmx/protocol/browser'
import { parseNavigationTarget, useConversationPreview, usePluginContext, usePluginQuery, usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import { Button, Callout, EmptyState, LoadingState, PaneToolbar, Stack } from '@helmx/ui'
import { NOTES_DEFAULT_VAULT_ID, NOTES_PLUGIN_ID, NOTES_SCREEN_ID, noteLineAnchor, validateNoteRevision, withNoteSource } from '../navigation.js'
import { MARKDOWN_EXT_RE } from '../text-primitives.js'
import { downloadVaultAsset, resolveRelativeAssetPath, VaultAssetBlobCache } from './asset-cache.ts'
import { NOTES_COPY, notesAssetDownloadFailed } from './copy.ts'
import { buildClientNoteDeepLinkTarget, parseNoteLineAnchor, parsePersistedVaultId, resolveNoteLink, vaultActionParam, type NoteLinkTarget, type NoteReadResult } from './models.ts'
import { NoteMarkdownView } from './NoteMarkdownView.tsx'

function readReferenceLocation(reference: ContextReference) {
  if (reference.provider !== NOTES_PLUGIN_ID) return null
  const hash = MARKDOWN_EXT_RE.test(reference.id) ? -1 : reference.id.lastIndexOf('#')
  const base = hash < 0 ? reference.id : reference.id.slice(0, hash)
  const colon = base.indexOf(':')
  const vaultId = colon < 0 ? NOTES_DEFAULT_VAULT_ID : parsePersistedVaultId(base.slice(0, colon))
  const relPath = base.slice(colon + 1).trim()
  const range = hash < 0 ? undefined : parseNoteLineAnchor(reference.id.slice(hash + 1))
  if (vaultId === undefined || !MARKDOWN_EXT_RE.test(relPath) || range === null) return null

  // The ID is the identity and line range. Only a matching Notes target can supply a revision.
  const target = parseNavigationTarget(reference.target)
  const params = target?.kind === 'screen' && target.pluginId === NOTES_PLUGIN_ID && target.screenId === NOTES_SCREEN_ID
    ? target.params : undefined
  if (reference.target !== undefined && (params?.['path'] !== relPath || (params['vault'] ?? NOTES_DEFAULT_VAULT_ID) !== vaultId)) return null
  const rawRevision = range ? params?.['revision'] : undefined
  const revision = validateNoteRevision(rawRevision)
  if (rawRevision !== undefined && revision === undefined) return null
  return { vaultId, relPath, range, revision, bindingId: params?.['binding'] }
}

export function NoteReferencePreview({ reference, onClose, onOpenInWorkbench }: ReferencePreviewSlotProps): ReactNode {
  const preview = useConversationPreview()
  const { conversationId, fetchRoute, locale, notify, openScreen } = usePluginContext()
  const t = usePluginTranslator()
  const location = readReferenceLocation(reference)
  const range = location?.range
  const query = usePluginQuery<NoteReadResult>('read_text', location ? {
    ...vaultActionParam(location.vaultId), path: location.relPath,
    ...(location.bindingId !== undefined && { expectedBindingId: location.bindingId }),
    ...(range && { offset: range.line, limit: range.endLine - range.line + 1 }),
  } : {}, { enabled: location !== null, revision: location?.revision })
  const images = useMemo(() => new VaultAssetBlobCache(fetchRoute, { maxIdleEntries: 0 }), [fetchRoute])

  if (!location) return <Callout tone="err">{t(NOTES_COPY.invalidReference)}</Callout>
  if (query.error !== undefined) return <Callout tone="err">{query.error}</Callout>
  if (!query.ready || !query.data) return <LoadingState label={t(NOTES_COPY.loadingNote)} />

  const note = query.data
  const { vaultId, relPath, revision } = location
  if (note.vault !== vaultId || note.path !== relPath) return <Callout tone="err">{t(NOTES_COPY.invalidReference)}</Callout>
  const stale = range !== undefined && (note.startLine !== range.line || note.endLine !== range.endLine ||
    (revision !== undefined && revision !== note.sha256))

  const openNote = ({ relPath, vaultId, anchor, revision }: NoteLinkTarget): void => {
    onClose(() => openScreen(withNoteSource(buildClientNoteDeepLinkTarget(relPath, vaultId, anchor, revision), conversationId), { tabMode: 'pinned' }))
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
        vaultId, relPath, ...(!stale && range && { anchor: noteLineAnchor(range.line, range.endLine), revision: note.sha256 }),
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
