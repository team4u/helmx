/**
 * Vault asset plumbing for the notes library (`builtin:notes`).
 * Owns the authenticated `VaultAssetBlobCache`, the per-session staged-removed /
 * uploaded asset ledgers used to reclaim orphaned files on tab close / edit exit /
 * delete, silent cleanup, upload/download and the per-note WYSIWYG image resolver.
 * Split from `useNotesLibraryModel` because every one of those flows only needs the
 * open-tab / session refs, never the tab or editor state machines themselves.
 */
import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import type { MarkdownViewProps } from '@helmx/plugin-client'
import { useKeepAliveCleanup, type TabStripState } from '@helmx/ui'
import { NOTES_DEFAULT_VAULT_ID, parseNoteTabKey, vaultActionParam } from './models.ts'
import {
  VaultAssetBlobCache,
  downloadVaultAsset,
  extractAllNoteAssetPaths,
  resolveRelativeAssetPath,
  uploadVaultAssetFile,
  type UploadedVaultAsset,
} from './asset-cache.ts'
import { notesAssetDownloadFailed, notesAssetUploadFailed } from './copy.ts'
import type { NoteTabSession } from './note-session.ts'

export function addAssetPathToSessionMap(
  map: Map<string, Set<string>>,
  notePath: string,
  assetPath: string,
): void {
  if (notePath === '' || assetPath === '') return
  let set = map.get(notePath)
  if (set === undefined) {
    set = new Set()
    map.set(notePath, set)
  }
  set.add(assetPath)
}

export function consumeAssetPathsFromSessionMap(
  map: Map<string, Set<string>>,
  notePath: string,
): string[] {
  const set = map.get(notePath)
  if (set === undefined) return []
  map.delete(notePath)
  return [...set]
}

export interface UseVaultAssetsInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  tabStateRef: RefObject<TabStripState>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  activeVaultIdRef: RefObject<string>
}

export interface VaultAssetsApi {
  assetCache: VaultAssetBlobCache
  stagedRemovedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  sessionUploadedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  collectOtherOpenDraftAssets: (excludeTabKey: string) => Set<string>
  cleanupUnusedAssetsSilently: (
    candidates: Iterable<string>,
    excludeTabKey: string,
  ) => Promise<number>
  downloadAsset: (assetPath: string, filename?: string, vaultId?: string) => Promise<void>
  uploadAssetForNote: (tabKey: string, file: File) => Promise<UploadedVaultAsset>
  stageRemoveAssetForNote: (tabKey: string, assetPath: string) => void
  getResolveImageForNote: (tabKey: string) => NonNullable<MarkdownViewProps['resolveImage']>
}

export function useVaultAssets(input: UseVaultAssetsInput): VaultAssetsApi {
  const { ctx, locale, tabStateRef, sessionsRef, activeVaultIdRef } = input

  // Authenticated Vault attachment blob cache (ref-counted, bounded LRU; preserved across
  // `<KeepAliveBoundary>` hide/show and deterministically disposed on true unmount or ctx swap).
  const assetCache = useMemo(
    () => new VaultAssetBlobCache((routePath, init) => ctx.fetchRoute(routePath, init)),
    [ctx],
  )
  const prevAssetCacheRef = useRef(assetCache)
  useEffect(() => {
    if (prevAssetCacheRef.current !== assetCache) {
      prevAssetCacheRef.current.disposeAll()
      prevAssetCacheRef.current = assetCache
    }
  }, [assetCache])
  useKeepAliveCleanup(() => {
    if (prevAssetCacheRef.current !== assetCache) {
      prevAssetCacheRef.current.disposeAll()
      prevAssetCacheRef.current = assetCache
    }
    assetCache.disposeAll()
  })

  const stagedRemovedAssetsByPathRef = useRef<Map<string, Set<string>>>(new Map())
  const sessionUploadedAssetsByPathRef = useRef<Map<string, Set<string>>>(new Map())

  const collectOtherOpenDraftAssets = useCallback((excludeTabKey: string): Set<string> => {
    const { vaultId: targetVaultId } = parseNoteTabKey(excludeTabKey)
    const used = new Set<string>()
    for (const tab of tabStateRef.current.tabs) {
      if (tab.fixed === true || tab.key === excludeTabKey) continue
      const parsed = parseNoteTabKey(tab.key)
      if (parsed.vaultId !== targetVaultId) continue
      const sess = sessionsRef.current[tab.key]
      if (sess?.editing !== true) continue
      for (const assetPath of extractAllNoteAssetPaths(parsed.relPath, sess.draftContent)) {
        used.add(assetPath)
      }
    }
    return used
  }, [tabStateRef, sessionsRef])

  const cleanupUnusedAssetsSilently = useCallback(
    async (candidates: Iterable<string>, excludeTabKey: string): Promise<number> => {
      const unique = [...new Set(candidates)].filter((p) => p !== '')
      if (unique.length === 0) return 0
      const { vaultId } = parseNoteTabKey(excludeTabKey)
      const otherDraftAssets = collectOtherOpenDraftAssets(excludeTabKey)
      let deletedCount = 0
      for (const assetPath of unique) {
        if (otherDraftAssets.has(assetPath)) continue
        try {
          await ctx.callAction('delete_asset', {
            ...vaultActionParam(vaultId),
            path: assetPath,
          })
          assetCache.evict(assetPath, vaultId)
          deletedCount += 1
        } catch {
          // 409 notes_asset_in_use, 404, or transient errors safely preserve the asset on disk.
        }
      }
      return deletedCount
    },
    [ctx, assetCache, collectOtherOpenDraftAssets],
  )

  const stageRemoveAssetForNote = useCallback((notePath: string, assetPath: string): void => {
    addAssetPathToSessionMap(stagedRemovedAssetsByPathRef.current, notePath, assetPath)
  }, [])

  const downloadAsset = useCallback(
    async (assetPath: string, filename?: string, vaultId?: string): Promise<void> => {
      try {
        await downloadVaultAsset(
          (routePath, init) => ctx.fetchRoute(routePath, init),
          assetPath,
          filename,
          vaultId ?? activeVaultIdRef.current,
        )
      } catch (err) {
        ctx.notify(notesAssetDownloadFailed(err, locale), 'error')
      }
    },
    [ctx, locale, activeVaultIdRef],
  )

  const uploadAssetForNote = useCallback(
    async (tabKey: string, file: File): Promise<UploadedVaultAsset> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      try {
        const uploaded = await uploadVaultAssetFile(
          (routePath, init) => ctx.fetchRoute(routePath, init),
          file,
          relPath,
          vaultId,
        )
        addAssetPathToSessionMap(sessionUploadedAssetsByPathRef.current, tabKey, uploaded.path)
        return uploaded
      } catch (err) {
        ctx.notify(notesAssetUploadFailed(err, locale), 'error')
        throw err
      }
    },
    [ctx, locale],
  )

  const resolveImageFnCacheRef = useRef<
    Map<string, NonNullable<MarkdownViewProps['resolveImage']>>
  >(new Map())

  // Clear cached per-note image resolver closures if assetCache instance changes.
  useEffect(() => {
    resolveImageFnCacheRef.current.clear()
  }, [assetCache])

  const getResolveImageForNote = useCallback(
    (tabKey: string): NonNullable<MarkdownViewProps['resolveImage']> => {
      let cached = resolveImageFnCacheRef.current.get(tabKey)
      if (cached === undefined) {
        const { vaultId, relPath } = parseNoteTabKey(tabKey)
        const allowAnyVaultFolder = vaultId !== NOTES_DEFAULT_VAULT_ID
        cached = async (src: string, signal: AbortSignal) => {
          const assetPath = resolveRelativeAssetPath(relPath, src, { allowAnyVaultFolder })
          if (assetPath === null) return null
          const acquired = await assetCache.acquire(assetPath, signal, vaultId)
          if (acquired === null) return null
          return {
            url: acquired.url,
            mime: acquired.mime,
            dispose: acquired.release,
          }
        }
        resolveImageFnCacheRef.current.set(tabKey, cached)
      }
      return cached
    },
    [assetCache],
  )

  return {
    assetCache,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
    collectOtherOpenDraftAssets,
    cleanupUnusedAssetsSilently,
    downloadAsset,
    uploadAssetForNote,
    stageRemoveAssetForNote,
    getResolveImageForNote,
  }
}
