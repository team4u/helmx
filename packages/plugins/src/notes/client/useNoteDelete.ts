/**
 * Note deletion flow for the notes library (`builtin:notes`): inspecting the target note's
 * assets (orphan vs shared, cross-checked against other open drafts) before the confirm
 * dialog, then deleting with optional orphan-asset cleanup, cache eviction, tab close and
 * silent index refresh. Extracted from `useNotesLibraryModel` because it is a self-contained
 * request-sequence-guarded state machine that only borrows the tab-close and asset helpers.
 */
import { useCallback, useRef, useState, type RefObject } from 'react'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import { usePluginAction } from '@helmx/plugin-client'
import { closeTab, type TabStripState } from '@helmx/ui'
import {
  buildClientNoteDeepLinkTarget,
  makeNoteTabKey,
  vaultActionParam,
  type NoteDeleteResult,
  type NotesListAssetsResult,
} from './models.ts'
import { extractAllNoteAssetPaths, type VaultAssetBlobCache } from './asset-cache.ts'
import { splitNoteSegments } from './note-segments.ts'
import {
  notesActionFailed,
  notesDeletedNotice,
} from './copy.ts'
import type { NoteTabSession } from './note-session.ts'
import { invalidateNotesVaultIndex } from './notes-cache.ts'

export interface PendingDeleteTarget {
  vaultId?: string
  path: string
  title: string
}

export interface PendingDeleteAssetItem {
  path: string
  name: string
  referencedBy: string[]
  inOtherDraft: boolean
  existsOnDisk: boolean
}

export interface PendingDeleteAssetsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  orphanAssets: PendingDeleteAssetItem[]
  sharedAssets: PendingDeleteAssetItem[]
  scanComplete: boolean
  error?: string
}

const EMPTY_PENDING_DELETE_ASSETS: PendingDeleteAssetsState = {
  status: 'idle',
  orphanAssets: [],
  sharedAssets: [],
  scanComplete: true,
}

export interface UseNoteDeleteInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  multiDocHosted: boolean
  closeHostTab?: (options?: { force?: boolean }) => void
  activeVaultIdRef: RefObject<string>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  tabStateRef: RefObject<TabStripState>
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
  clearAutoSaveTimer: (notePath: string) => void
  destroyEditorForPath: (notePath: string) => void
  assetCache: VaultAssetBlobCache
  collectOtherOpenDraftAssets: (excludeTabKey: string) => Set<string>
  stagedRemovedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  sessionUploadedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string; force?: boolean }) => Promise<void>
}

export interface NoteDeleteApi {
  deleting: boolean
  pendingDelete: PendingDeleteTarget | null
  pendingDeleteAssets: PendingDeleteAssetsState
  deleteOrphanAssetsChecked: boolean
  setDeleteOrphanAssetsChecked: (checked: boolean) => void
  requestDelete: (target: PendingDeleteTarget | null) => void
  confirmDelete: () => void
}

export function useNoteDelete(input: UseNoteDeleteInput): NoteDeleteApi {
  const {
    ctx,
    locale,
    multiDocHosted,
    closeHostTab,
    activeVaultIdRef,
    sessionsRef,
    tabStateRef,
    applyTabStateAndSyncUrl,
    clearAutoSaveTimer,
    destroyEditorForPath,
    assetCache,
    collectOtherOpenDraftAssets,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
    fetchIndex,
  } = input

  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null)
  const [pendingDeleteAssets, setPendingDeleteAssets] = useState<PendingDeleteAssetsState>(
    EMPTY_PENDING_DELETE_ASSETS,
  )
  const [deleteOrphanAssetsChecked, setDeleteOrphanAssetsChecked] = useState<boolean>(true)
  const deleteInspectReqSeqRef = useRef(0)

  const deleteAction = usePluginAction({
    notifyError: false,
    formatError: (err) => notesActionFailed(err, locale),
  })

  const requestDelete = useCallback(
    (target: PendingDeleteTarget | null): void => {
      const reqId = (deleteInspectReqSeqRef.current += 1)
      setPendingDelete(target)
      setDeleteOrphanAssetsChecked(true)
      if (target === null) {
        setPendingDeleteAssets(EMPTY_PENDING_DELETE_ASSETS)
        return
      }

      const targetVaultId = target.vaultId ?? activeVaultIdRef.current
      const targetTabKey = makeNoteTabKey(targetVaultId, target.path)
      const existingSession = sessionsRef.current[targetTabKey]
      if (existingSession?.note !== undefined && !existingSession.editing) {
        const segments = splitNoteSegments(existingSession.note.content)
        const combined =
          segments.rawRecord !== undefined && segments.rawRecord !== ''
            ? `${segments.body}\n\n${segments.rawRecord}`
            : segments.body
        if (extractAllNoteAssetPaths(target.path, combined).length === 0) {
          setPendingDeleteAssets({
            status: 'ready',
            orphanAssets: [],
            sharedAssets: [],
            scanComplete: true,
          })
          return
        }
      }

      setPendingDeleteAssets({
        status: 'loading',
        orphanAssets: [],
        sharedAssets: [],
        scanComplete: true,
      })

      void (async () => {
        try {
          const res = (await ctx.callAction('list_assets', {
            ...vaultActionParam(targetVaultId),
            notePath: target.path,
            includeReferences: true,
          })) as NotesListAssetsResult
          if (deleteInspectReqSeqRef.current !== reqId) return
          const scanComplete = res.referenceScanComplete !== false
          const otherDraftAssets = collectOtherOpenDraftAssets(targetTabKey)
          const orphanAssets: PendingDeleteAssetItem[] = []
          const sharedAssets: PendingDeleteAssetItem[] = []

          for (const asset of res.assets) {
            if (asset.existsOnDisk === false) continue
            const otherNotes = (asset.referencedBy ?? []).filter((p) => p !== target.path)
            const inOtherDraft = otherDraftAssets.has(asset.path)
            const item: PendingDeleteAssetItem = {
              path: asset.path,
              name: asset.name,
              referencedBy: otherNotes,
              inOtherDraft,
              existsOnDisk: true,
            }
            if (scanComplete && otherNotes.length === 0 && !inOtherDraft) {
              orphanAssets.push(item)
            } else {
              sharedAssets.push(item)
            }
          }

          setPendingDeleteAssets({
            status: 'ready',
            orphanAssets,
            sharedAssets,
            scanComplete,
          })
        } catch (err) {
          if (deleteInspectReqSeqRef.current !== reqId) return
          setPendingDeleteAssets({
            status: 'error',
            orphanAssets: [],
            sharedAssets: [],
            scanComplete: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })()
    },
    [ctx, activeVaultIdRef, collectOtherOpenDraftAssets, sessionsRef],
  )

  const confirmDelete = useCallback((): void => {
    const target = pendingDelete
    if (target === null || pendingDeleteAssets.status === 'loading') return
    const targetVaultId = target.vaultId ?? activeVaultIdRef.current
    const targetTabKey = makeNoteTabKey(targetVaultId, target.path)
    const shouldDeleteOrphans =
      deleteOrphanAssetsChecked &&
      pendingDeleteAssets.status === 'ready' &&
      pendingDeleteAssets.scanComplete &&
      pendingDeleteAssets.orphanAssets.length > 0
    const excludeAssets = shouldDeleteOrphans ? [...collectOtherOpenDraftAssets(targetTabKey)] : []

    deleteInspectReqSeqRef.current += 1
    setPendingDelete(null)
    setPendingDeleteAssets(EMPTY_PENDING_DELETE_ASSETS)
    setDeleteOrphanAssetsChecked(true)

    void deleteAction.run(
      'delete',
      {
        ...vaultActionParam(targetVaultId),
        path: target.path,
        ...(shouldDeleteOrphans
          ? {
              deleteOrphanAssets: true,
              ...(excludeAssets.length > 0 ? { excludeAssets } : {}),
            }
          : {}),
      },
      {
        key: 'delete',
        onSuccess: (rawResult) => {
          const res = (rawResult ?? {}) as Partial<NoteDeleteResult>
          const deletedAssets = Array.isArray(res.deletedAssets) ? res.deletedAssets : []
          for (const assetPath of deletedAssets) {
            assetCache.evict(assetPath, targetVaultId)
          }
          stagedRemovedAssetsByPathRef.current.delete(targetTabKey)
          sessionUploadedAssetsByPathRef.current.delete(targetTabKey)
          clearAutoSaveTimer(targetTabKey)
          ctx.notify(notesDeletedNotice(target.title, locale, deletedAssets.length), 'info')
          destroyEditorForPath(targetTabKey)
          invalidateNotesVaultIndex(targetVaultId)
          void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
          if (multiDocHosted) {
            if (targetTabKey === tabStateRef.current.activeKey) {
              closeHostTab?.({ force: true })
            } else {
              ctx.closeScreen?.(buildClientNoteDeepLinkTarget(target.path, targetVaultId), {
                force: true,
              })
            }
          } else {
            const nextTabs = closeTab(tabStateRef.current, targetTabKey)
            applyTabStateAndSyncUrl(nextTabs)
          }
        },
        onError: (message) => {
          ctx.notify(message, 'error')
        },
      },
    )
  }, [
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    activeVaultIdRef,
    collectOtherOpenDraftAssets,
    deleteAction,
    assetCache,
    clearAutoSaveTimer,
    closeHostTab,
    ctx,
    locale,
    multiDocHosted,
    destroyEditorForPath,
    applyTabStateAndSyncUrl,
    fetchIndex,
    sessionUploadedAssetsByPathRef,
    stagedRemovedAssetsByPathRef,
    tabStateRef,
  ])

  return {
    deleting: deleteAction.pending && deleteAction.pendingKey === 'delete',
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    setDeleteOrphanAssetsChecked,
    requestDelete,
    confirmDelete,
  }
}
