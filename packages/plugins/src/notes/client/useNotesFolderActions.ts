/**
 * Folder lifecycle (`create_folder`, `rename_folder`, `delete_folder`) and sidebar/menu
 * note move/rename operations for `builtin:notes`.
 *
 * Guarantees:
 * - Flushes dirty drafts inside an affected folder or moved note before invoking FS mutations;
 * - Migrates open tabs in-place (`replaceTarget` in `multiDocHosted` mode; in-place tab/session
 *   migration in embedded/split mode) and closes tabs whose backing files were deleted;
 * - Keeps active `?folder=` URL filter and expanded sidebar directories synchronized.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { closeTab, type TabStripState } from '@helmx/ui'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import type { VaultAssetBlobCache } from './asset-cache.ts'
import {
  notesFolderCreatedNotice,
  notesFolderDeletedNotice,
  notesFolderRenameDirtyBlockedError,
  notesFolderRenamedNotice,
  notesNoteMovedNotice,
  notesNoteRenamedNotice,
} from './copy.ts'
import {
  buildClientNoteDeepLinkTarget,
  getNoteBasenameTitle,
  getParentFolder,
  makeNoteTabKey,
  normalizeFolderParam,
  vaultActionParam,
  type CreateFolderResult,
  type DeleteFolderResult,
  type NoteReadResult,
  type NoteRenameResult,
  type RenameFolderResult,
} from './models.ts'
import {
  hasPendingTitleRename,
  isNoteContentDirty,
  type NoteTabSession,
} from './note-session.ts'
import { invalidateNotesVaultIndex, markPendingInitialEdit } from './notes-cache.ts'

export interface UseNotesFolderActionsInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  multiDocHosted: boolean
  closeHostTab?: (options?: { force?: boolean }) => void
  mountedRef: RefObject<boolean>
  activeVaultIdRef: RefObject<string>
  folder: string
  tabStateRef: RefObject<TabStripState>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  setSessionsByPath: Dispatch<SetStateAction<Record<string, NoteTabSession>>>
  patchSession: (notePath: string, updater: (prev: NoteTabSession) => NoteTabSession) => void
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
  updateParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
  expandDirAndAncestors: (dirPath: string) => void
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string; force?: boolean }) => Promise<void>
  flushSave: (tabKey: string) => Promise<boolean>
  clearAutoSaveTimer: (tabKey: string) => void
  selfSavesInFlightRef: RefObject<number>
  selfSaveAckTimestampsRef: RefObject<number[]>
  readReqSeqByPathRef: RefObject<Map<string, number>>
  stagedRemovedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  sessionUploadedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  assetCache: VaultAssetBlobCache
}

export interface NotesFolderActionsApi {
  createFolder: (folderPath: string) => Promise<CreateFolderResult>
  renameFolder: (oldFolderPath: string, newFolderPath: string) => Promise<RenameFolderResult>
  deleteFolder: (
    folderPath: string,
    options?: { recursive?: boolean; deleteOrphanAssets?: boolean },
  ) => Promise<DeleteFolderResult>
  moveOrRenameNoteByPath: (
    notePath: string,
    options: { title?: string; newFolder?: string },
  ) => Promise<NoteRenameResult>
}

function migrateAssetMapKey(map: Map<string, Set<string>>, oldKey: string, newKey: string): void {
  if (oldKey === newKey) return
  const existing = map.get(oldKey)
  if (existing === undefined) return
  map.delete(oldKey)
  const merged = map.get(newKey) ?? new Set<string>()
  for (const item of existing) merged.add(item)
  map.set(newKey, merged)
}

function replaceTabKeyInStrip(
  prev: TabStripState,
  oldKey: string,
  newKey: string,
  meta: { label: string; title: string },
): TabStripState {
  if (!prev.tabs.some((tab) => tab.key === oldKey)) return prev
  return {
    tabs: prev.tabs.map((tab) =>
      tab.key === oldKey ? { ...tab, key: newKey, label: meta.label, title: meta.title } : tab,
    ),
    activeKey: prev.activeKey === oldKey ? newKey : prev.activeKey,
    mru: prev.mru.map((k) => (k === oldKey ? newKey : k)),
  }
}

export function useNotesFolderActions(input: UseNotesFolderActionsInput): NotesFolderActionsApi {
  const {
    ctx,
    locale,
    multiDocHosted,
    closeHostTab,
    mountedRef,
    activeVaultIdRef,
    folder,
    tabStateRef,
    sessionsRef,
    setSessionsByPath,
    patchSession,
    applyTabStateAndSyncUrl,
    updateParams,
    expandDirAndAncestors,
    fetchIndex,
    flushSave,
    clearAutoSaveTimer,
    selfSavesInFlightRef,
    selfSaveAckTimestampsRef,
    readReqSeqByPathRef,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
    assetCache,
  } = input

  const createFolder = useCallback(
    async (folderPath: string): Promise<CreateFolderResult> => {
      const targetVaultId = activeVaultIdRef.current
      const normalized = normalizeFolderParam(folderPath)
      const res = (await ctx.callAction('create_folder', {
        ...vaultActionParam(targetVaultId),
        path: normalized,
      })) as CreateFolderResult
      if (!mountedRef.current) return res
      const createdPath = typeof res?.path === 'string' && res.path !== '' ? res.path : normalized
      expandDirAndAncestors(createdPath)
      invalidateNotesVaultIndex(targetVaultId)
      void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
      ctx.notify(notesFolderCreatedNotice(createdPath, locale), 'info')
      return res
    },
    [activeVaultIdRef, ctx, expandDirAndAncestors, fetchIndex, locale, mountedRef],
  )

  const renameFolder = useCallback(
    async (oldFolderPath: string, newFolderPath: string): Promise<RenameFolderResult> => {
      const targetVaultId = activeVaultIdRef.current
      const oldNorm = normalizeFolderParam(oldFolderPath)
      const newNorm = normalizeFolderParam(newFolderPath)
      const prefix = `${oldNorm}/`

      // 1. Flush any dirty open sessions inside the renamed subtree before moving files on disk.
      const affectedTabKeys = Object.entries(sessionsRef.current)
        .filter(([, sess]) => sess.vaultId === targetVaultId && sess.path.startsWith(prefix))
        .map(([key]) => key)
      for (const tabKey of affectedTabKeys) {
        const sess = sessionsRef.current[tabKey]
        if (isNoteContentDirty(sess) || hasPendingTitleRename(sess)) {
          const ok = await flushSave(tabKey)
          if (!mountedRef.current) {
            throw new Error(notesFolderRenameDirtyBlockedError(locale))
          }
          if (!ok) {
            throw new Error(notesFolderRenameDirtyBlockedError(locale))
          }
        }
      }

      selfSavesInFlightRef.current += 1
      try {
        const res = (await ctx.callAction('rename_folder', {
          ...vaultActionParam(targetVaultId),
          path: oldNorm,
          newPath: newNorm,
        })) as RenameFolderResult
        if (!mountedRef.current) return res

        selfSaveAckTimestampsRef.current.push(Date.now())
        const movedPairs = Array.isArray(res?.movedNotes) ? res.movedNotes : []
        const movedMap = new Map<string, string>(movedPairs.map((p) => [p.oldPath, p.path]))
        const finalNewFolder = typeof res?.path === 'string' && res.path !== '' ? res.path : newNorm

        // 2. Migrate any open sessions/tabs under the renamed folder.
        if (multiDocHosted) {
          for (const oldTabKey of affectedTabKeys) {
            const sess = sessionsRef.current[oldTabKey]
            if (sess === undefined) continue
            const nextRel =
              movedMap.get(sess.path) ??
              (sess.path.startsWith(prefix) ? `${finalNewFolder}${sess.path.slice(oldNorm.length)}` : sess.path)
            if (nextRel === sess.path) continue
            const newTabKey = makeNoteTabKey(targetVaultId, nextRel)
            clearAutoSaveTimer(oldTabKey)
            migrateAssetMapKey(stagedRemovedAssetsByPathRef.current, oldTabKey, newTabKey)
            migrateAssetMapKey(sessionUploadedAssetsByPathRef.current, oldTabKey, newTabKey)
            if (sess.note !== undefined) {
              const migratedNote: NoteReadResult = { ...sess.note, path: nextRel }
              markPendingInitialEdit(newTabKey, migratedNote, { editing: sess.editing, initialFocus: null })
            }
            patchSession(oldTabKey, (existing) => ({
              ...existing,
              editing: false,
              draftTitle: undefined,
              saving: false,
              completing: false,
            }))
            ctx.openScreen(buildClientNoteDeepLinkTarget(nextRel, targetVaultId), {
              tabMode: 'pinned',
              history: 'replace',
              replaceTarget: buildClientNoteDeepLinkTarget(sess.path, targetVaultId),
            })
          }
        } else if (affectedTabKeys.length > 0) {
          let nextTabs = tabStateRef.current
          const nextSessions = { ...sessionsRef.current }
          for (const oldTabKey of affectedTabKeys) {
            const sess = nextSessions[oldTabKey]
            if (sess === undefined) continue
            const nextRel =
              movedMap.get(sess.path) ??
              (sess.path.startsWith(prefix) ? `${finalNewFolder}${sess.path.slice(oldNorm.length)}` : sess.path)
            if (nextRel === sess.path) continue
            const newTabKey = makeNoteTabKey(targetVaultId, nextRel)
            clearAutoSaveTimer(oldTabKey)
            migrateAssetMapKey(stagedRemovedAssetsByPathRef.current, oldTabKey, newTabKey)
            migrateAssetMapKey(sessionUploadedAssetsByPathRef.current, oldTabKey, newTabKey)
            delete nextSessions[oldTabKey]
            readReqSeqByPathRef.current.delete(oldTabKey)
            const nextNote = sess.note !== undefined ? { ...sess.note, path: nextRel } : undefined
            nextSessions[newTabKey] = {
              ...sess,
              key: newTabKey,
              path: nextRel,
              note: nextNote,
            }
            nextTabs = replaceTabKeyInStrip(nextTabs, oldTabKey, newTabKey, {
              label: nextNote?.title ?? getNoteBasenameTitle(nextRel),
              title: nextRel,
            })
          }
          sessionsRef.current = nextSessions
          if (mountedRef.current) setSessionsByPath(nextSessions)
          applyTabStateAndSyncUrl(nextTabs)
        }

        // 3. Synchronize active `?folder=` scope if it was pointing inside the renamed subtree.
        if (folder === oldNorm) {
          updateParams({ folder: finalNewFolder })
        } else if (folder.startsWith(prefix)) {
          updateParams({ folder: `${finalNewFolder}${folder.slice(oldNorm.length)}` })
        }

        expandDirAndAncestors(finalNewFolder)
        invalidateNotesVaultIndex(targetVaultId)
        void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
        ctx.notify(notesFolderRenamedNotice(oldNorm, finalNewFolder, locale), 'info')
        return res
      } finally {
        selfSavesInFlightRef.current = Math.max(0, selfSavesInFlightRef.current - 1)
      }
    },
    [
      activeVaultIdRef,
      applyTabStateAndSyncUrl,
      clearAutoSaveTimer,
      ctx,
      expandDirAndAncestors,
      fetchIndex,
      flushSave,
      folder,
      locale,
      mountedRef,
      multiDocHosted,
      patchSession,
      readReqSeqByPathRef,
      selfSaveAckTimestampsRef,
      selfSavesInFlightRef,
      sessionUploadedAssetsByPathRef,
      sessionsRef,
      setSessionsByPath,
      stagedRemovedAssetsByPathRef,
      tabStateRef,
      updateParams,
    ],
  )

  const deleteFolder = useCallback(
    async (
      folderPath: string,
      options?: { recursive?: boolean; deleteOrphanAssets?: boolean },
    ): Promise<DeleteFolderResult> => {
      const targetVaultId = activeVaultIdRef.current
      const normFolder = normalizeFolderParam(folderPath)
      const prefix = `${normFolder}/`

      const res = (await ctx.callAction('delete_folder', {
        ...vaultActionParam(targetVaultId),
        path: normFolder,
        ...(options?.recursive === true ? { recursive: true } : {}),
        ...(options?.deleteOrphanAssets === true ? { deleteOrphanAssets: true } : {}),
      })) as DeleteFolderResult
      if (!mountedRef.current) return res

      const deletedAssets = Array.isArray(res?.deletedAssets) ? res.deletedAssets : []
      for (const assetPath of deletedAssets) assetCache.evict(assetPath, targetVaultId)

      const deletedPaths = new Set<string>(Array.isArray(res?.deletedNotes) ? res.deletedNotes : [])
      for (const sess of Object.values(sessionsRef.current)) {
        if (sess.vaultId === targetVaultId && sess.path.startsWith(prefix)) {
          deletedPaths.add(sess.path)
        }
      }

      if (multiDocHosted) {
        for (const relPath of deletedPaths) {
          const tabKey = makeNoteTabKey(targetVaultId, relPath)
          clearAutoSaveTimer(tabKey)
          stagedRemovedAssetsByPathRef.current.delete(tabKey)
          sessionUploadedAssetsByPathRef.current.delete(tabKey)
          if (tabKey === tabStateRef.current.activeKey) {
            closeHostTab?.({ force: true })
          } else {
            ctx.closeScreen?.(buildClientNoteDeepLinkTarget(relPath, targetVaultId), { force: true })
          }
        }
      } else {
        let nextTabs = tabStateRef.current
        const nextSessions = { ...sessionsRef.current }
        let changedSessions = false
        for (const relPath of deletedPaths) {
          const tabKey = makeNoteTabKey(targetVaultId, relPath)
          clearAutoSaveTimer(tabKey)
          stagedRemovedAssetsByPathRef.current.delete(tabKey)
          sessionUploadedAssetsByPathRef.current.delete(tabKey)
          if (tabKey in nextSessions) {
            delete nextSessions[tabKey]
            changedSessions = true
          }
          nextTabs = closeTab(nextTabs, tabKey)
        }
        if (changedSessions) {
          sessionsRef.current = nextSessions
          if (mountedRef.current) setSessionsByPath(nextSessions)
        }
        if (nextTabs !== tabStateRef.current) {
          applyTabStateAndSyncUrl(nextTabs)
        }
      }

      if (folder === normFolder || folder.startsWith(prefix)) {
        const parent = getParentFolder(normFolder)
        updateParams({ folder: parent === '' ? undefined : parent })
      }

      invalidateNotesVaultIndex(targetVaultId)
      void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
      const noteCount = Array.isArray(res?.deletedNotes) ? res.deletedNotes.length : 0
      ctx.notify(notesFolderDeletedNotice(normFolder, noteCount, locale, deletedAssets.length), 'info')
      return res
    },
    [
      activeVaultIdRef,
      applyTabStateAndSyncUrl,
      assetCache,
      clearAutoSaveTimer,
      closeHostTab,
      ctx,
      fetchIndex,
      folder,
      locale,
      mountedRef,
      multiDocHosted,
      sessionUploadedAssetsByPathRef,
      sessionsRef,
      setSessionsByPath,
      stagedRemovedAssetsByPathRef,
      tabStateRef,
      updateParams,
    ],
  )

  const moveOrRenameNoteByPath = useCallback(
    async (
      notePath: string,
      options: { title?: string; newFolder?: string },
    ): Promise<NoteRenameResult> => {
      const targetVaultId = activeVaultIdRef.current
      const oldTabKey = makeNoteTabKey(targetVaultId, notePath)
      const existingSession = sessionsRef.current[oldTabKey]

      // Flush dirty edits if the target note is currently open in edit mode.
      if (isNoteContentDirty(existingSession)) {
        const saved = await flushSave(oldTabKey)
        if (!mountedRef.current || !saved) {
          throw new Error(notesFolderRenameDirtyBlockedError(locale))
        }
      }

      let actionPayload: Record<string, unknown>
      let destFolderForNotice: string | undefined
      if (options.newFolder !== undefined) {
        const cleanDestFolder = normalizeFolderParam(options.newFolder)
        const fileName = notePath.split('/').at(-1) ?? notePath
        const newPath = cleanDestFolder === '' ? fileName : `${cleanDestFolder}/${fileName}`
        actionPayload = { ...vaultActionParam(targetVaultId), path: notePath, newPath }
        destFolderForNotice = cleanDestFolder
      } else {
        const cleanTitle = (options.title ?? '').replace(/[\r\n]+/g, ' ').trim()
        actionPayload = { ...vaultActionParam(targetVaultId), path: notePath, title: cleanTitle }
      }

      selfSavesInFlightRef.current += 1
      try {
        const res = (await ctx.callAction('rename', actionPayload)) as NoteRenameResult
        if (!mountedRef.current) return res
        if (typeof res?.path !== 'string' || res.path.trim() === '') {
          throw new Error('Rename returned an invalid note path')
        }
        selfSaveAckTimestampsRef.current.push(Date.now())

        const newPath = res.path
        const newTitle = res.title || getNoteBasenameTitle(newPath)
        const newTabKey = makeNoteTabKey(targetVaultId, newPath)
        const currentSession = sessionsRef.current[oldTabKey]

        if (currentSession !== undefined && newPath !== notePath) {
          clearAutoSaveTimer(oldTabKey)
          migrateAssetMapKey(stagedRemovedAssetsByPathRef.current, oldTabKey, newTabKey)
          migrateAssetMapKey(sessionUploadedAssetsByPathRef.current, oldTabKey, newTabKey)

          const updatedNote: NoteReadResult | undefined =
            currentSession.note !== undefined
              ? {
                  ...currentSession.note,
                  path: newPath,
                  title: newTitle,
                  ...(res.sha256 !== undefined ? { sha256: res.sha256 } : {}),
                  modifiedAt: res.modifiedAt,
                  size: res.size,
                }
              : undefined

          if (multiDocHosted) {
            if (updatedNote !== undefined) {
              markPendingInitialEdit(newTabKey, updatedNote, {
                editing: currentSession.editing,
                initialFocus: null,
              })
            }
            patchSession(oldTabKey, (existing) => ({
              ...existing,
              editing: false,
              draftTitle: undefined,
              saving: false,
              completing: false,
            }))
            ctx.openScreen(buildClientNoteDeepLinkTarget(newPath, targetVaultId), {
              tabMode: 'pinned',
              history: 'replace',
              replaceTarget: buildClientNoteDeepLinkTarget(notePath, targetVaultId),
            })
          } else {
            const nextSessions = { ...sessionsRef.current }
            delete nextSessions[oldTabKey]
            readReqSeqByPathRef.current.delete(oldTabKey)
            nextSessions[newTabKey] = {
              ...currentSession,
              key: newTabKey,
              path: newPath,
              note: updatedNote,
              draftTitle: currentSession.editing ? newTitle : undefined,
              titleError: undefined,
            }
            sessionsRef.current = nextSessions
            if (mountedRef.current) setSessionsByPath(nextSessions)
            const nextTabs = replaceTabKeyInStrip(tabStateRef.current, oldTabKey, newTabKey, {
              label: newTitle,
              title: newPath,
            })
            applyTabStateAndSyncUrl(nextTabs)
          }
        }

        expandDirAndAncestors(getParentFolder(newPath))
        invalidateNotesVaultIndex(targetVaultId)
        void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
        if (destFolderForNotice !== undefined) {
          ctx.notify(notesNoteMovedNotice(newTitle, destFolderForNotice, locale), 'info')
        } else {
          ctx.notify(notesNoteRenamedNotice(newTitle, locale), 'info')
        }
        return res
      } finally {
        selfSavesInFlightRef.current = Math.max(0, selfSavesInFlightRef.current - 1)
      }
    },
    [
      activeVaultIdRef,
      applyTabStateAndSyncUrl,
      clearAutoSaveTimer,
      ctx,
      expandDirAndAncestors,
      fetchIndex,
      flushSave,
      locale,
      mountedRef,
      multiDocHosted,
      patchSession,
      readReqSeqByPathRef,
      selfSaveAckTimestampsRef,
      selfSavesInFlightRef,
      sessionUploadedAssetsByPathRef,
      sessionsRef,
      setSessionsByPath,
      stagedRemovedAssetsByPathRef,
      tabStateRef,
    ],
  )

  return {
    createFolder,
    renameFolder,
    deleteFolder,
    moveOrRenameNoteByPath,
  }
}
