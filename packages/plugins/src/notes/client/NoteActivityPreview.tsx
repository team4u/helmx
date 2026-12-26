import { useSyncExternalStore } from 'react'
import type { ScreenActivityPreviewProps } from '@helmx/protocol/browser'
import { usePluginQuery, usePluginLocale } from '@helmx/plugin-client'
import { EmptyState, LoadingState } from '@helmx/ui'
import { notesActionFailed } from './copy.ts'
import { makeNoteTabKey, parsePersistedVaultId, vaultActionParam, type NoteReadResult } from './models.ts'
import { getCachedVaultIndex, subscribeNotesCache } from './notes-cache.ts'
import { getOpenNoteContent, subscribeNotePreviews } from './notes-workspace-store.ts'
import { NoteCardPreview } from './NoteCardPreview.tsx'
import './styles.css'

export function NoteActivityPreview({ surface, params }: ScreenActivityPreviewProps) {
  const path = params?.['path']
  const vaultId = parsePersistedVaultId(params?.['vault'] ?? '')
  if (surface !== 'screen' || !path?.trim() || !vaultId) return null
  return <NoteBody key={makeNoteTabKey(vaultId, path)} vaultId={vaultId} path={path} />
}

function NoteBody({ vaultId, path }: { vaultId: string; path: string }) {
  const locale = usePluginLocale()
  const content = useSyncExternalStore(subscribeNotePreviews, () => getOpenNoteContent(vaultId, path))
  const cached = useSyncExternalStore(subscribeNotesCache, () => {
    const index = getCachedVaultIndex(vaultId)
    if (content !== undefined || index?.stale || index?.data?.vault !== vaultId) return undefined
    const note = index.data.notes.find((item) => item.path === path)
    return note?.preview || note?.excerpt
  })
  const { data, error: failure } = usePluginQuery<NoteReadResult>('read', {
    ...vaultActionParam(vaultId), path, live: true, limit: 14,
  }, { enabled: content === undefined && cached === undefined, retainData: true })
  const matches = data?.vault === vaultId && data.path === path
  const text = content ?? cached ?? (matches ? data.content : undefined)
  const error = failure ?? (data && !matches ? path : undefined)
  if (text === undefined) return error ? <EmptyState compact title={notesActionFailed(error, locale)} /> : <LoadingState iconSize={13} />
  if (!text.trim()) return <EmptyState compact title={locale === 'zh-CN' ? '正文为空' : 'Empty note'} />
  return <div className="notes-task-preview"><NoteCardPreview text={text.slice(0, 720)} locale={locale} /></div>
}
