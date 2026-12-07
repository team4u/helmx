/**
 * Vault list for the notes library (`builtin:notes`): fetching `vaults`, the derived
 * `vaults` / `vaultLabels` / active-vault info (with live node online status and the
 * doc-derived fallback before the first load), the "unlinked active vault" fallback, and
 * the add / rename / remove mutations. Switching the active vault (`selectVault`) stays
 * in `useNotesLibraryModel` because it owns the persisted + URL-derived `activeVaultId`.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from 'react'
import { resolveLocalizedText, type TabStripState } from '@helmx/ui'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import { useHostNodes, usePluginDoc } from '@helmx/plugin-client'
import {
  NOTES_CLIENT_SOURCES_DOC,
  NOTES_DEFAULT_VAULT_ID,
  readClientVaultSources,
  type NotesVaultInfo,
} from './models.ts'
import {
  NOTES_COPY,
  notesVaultAutoCommitNotice,
  notesVaultLinkedNotice,
  notesVaultRenamedNotice,
  notesVaultUnlinkedNotice,
} from './copy.ts'
import {
  ensureNotesVaults,
  getCachedVaultsSnapshot,
  getNotesCacheVersion,
  invalidateNotesVaultIndex,
  subscribeNotesCache,
} from './notes-cache.ts'

export interface UseVaultsInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  mountedRef: RefObject<boolean>
  metaRev: number
  activeVaultId: string
  activeVaultIdRef: RefObject<string>
  /** `index.vaultDir` of the default vault; only used for the pre-load fallback entry. */
  defaultVaultDir: string
  indexNodeOffline: boolean
  clearPersistedVaultId: () => void
  updateParams: (
    patch: Record<string, string | undefined>,
    options?: { push?: boolean },
  ) => void
  tabStateByVaultRef: RefObject<Map<string, TabStripState>>
  selectVault: (vaultId: string) => void
}

export interface VaultsApi {
  vaults: NotesVaultInfo[]
  vaultsRef: RefObject<NotesVaultInfo[]>
  vaultLabels: Readonly<Record<string, string>>
  activeVaultInfo: NotesVaultInfo | undefined
  activeVaultNodeId: string
  activeVaultOffline: boolean
  fetchVaults: (opts?: { force?: boolean }) => Promise<void>
  addVault: (input: {
    nodeId?: string
    path: string
    label?: string
    autoCommit?: boolean
  }) => Promise<NotesVaultInfo>
  renameVault: (id: string, label: string) => Promise<NotesVaultInfo>
  setVaultAutoCommit: (id: string, autoCommit: boolean) => Promise<NotesVaultInfo>
  removeVault: (id: string) => Promise<void>
}

export function useVaults(input: UseVaultsInput): VaultsApi {
  const {
    ctx,
    locale,
    mountedRef,
    metaRev,
    activeVaultId,
    activeVaultIdRef,
    defaultVaultDir,
    indexNodeOffline,
    clearPersistedVaultId,
    updateParams,
    tabStateByVaultRef,
    selectVault,
  } = input

  const hostNodes = useHostNodes()
  const rawSourcesDoc = usePluginDoc(NOTES_CLIENT_SOURCES_DOC)
  const docVaultSources = useMemo(() => readClientVaultSources(rawSourcesDoc), [rawSourcesDoc])
  const sourcesKey = useMemo(() => JSON.stringify(docVaultSources), [docVaultSources])

  const metaRevRef = useRef(metaRev)
  metaRevRef.current = metaRev
  const sourcesKeyRef = useRef(sourcesKey)
  sourcesKeyRef.current = sourcesKey

  const cacheVersion = useSyncExternalStore(
    subscribeNotesCache,
    getNotesCacheVersion,
    getNotesCacheVersion,
  )
  const cachedVaults = useMemo(() => {
    void cacheVersion
    return getCachedVaultsSnapshot()
  }, [cacheVersion])
  const vaultsState = cachedVaults.vaults
  const vaultsLoaded = cachedVaults.loaded

  const vaults = useMemo<NotesVaultInfo[]>(() => {
    const nodeOnlineMap = new Map<string, boolean>()
    if (Array.isArray(hostNodes)) {
      for (const n of hostNodes) {
        nodeOnlineMap.set(n.id, n.online)
      }
    }
    const resolveOnline = (nodeId: string, fallbackOnline: boolean): boolean => {
      if (nodeId === 'local') return true
      const live = nodeOnlineMap.get(nodeId)
      return live !== undefined ? live : fallbackOnline
    }
    if (vaultsState !== null && vaultsState.length > 0) {
      return vaultsState.map((v) => {
        const nodeId = typeof v.nodeId === 'string' && v.nodeId.trim() !== '' ? v.nodeId : 'local'
        const online = resolveOnline(nodeId, v.online !== false)
        const autoCommit = v.isDefault ? true : v.autoCommit === true
        return { ...v, nodeId, online, autoCommit }
      })
    }
    const defaultVaultPath =
      activeVaultId === NOTES_DEFAULT_VAULT_ID ? defaultVaultDir : ''
    return [
      {
        id: NOTES_DEFAULT_VAULT_ID,
        label: 'Default Vault',
        nodeId: 'local',
        path: defaultVaultPath,
        isDefault: true,
        exists: true,
        online: true,
        autoCommit: true,
      },
      ...docVaultSources.map((src) => ({
        id: src.id,
        label: src.label,
        nodeId: src.nodeId,
        path: src.path,
        isDefault: false,
        exists: true,
        online: resolveOnline(src.nodeId, true),
        autoCommit: src.autoCommit === true,
      })),
    ]
  }, [vaultsState, docVaultSources, activeVaultId, defaultVaultDir, hostNodes])
  const vaultsRef = useRef(vaults)
  vaultsRef.current = vaults
  const activeVaultInfo = useMemo(
    () => vaults.find((v) => v.id === activeVaultId),
    [vaults, activeVaultId],
  )
  const activeVaultNodeId = activeVaultInfo?.nodeId ?? 'local'
  const activeVaultOffline =
    (activeVaultInfo !== undefined && activeVaultInfo.online === false) || indexNodeOffline
  const vaultLabels = useMemo<Readonly<Record<string, string>>>(() => {
    const map: Record<string, string> = {}
    for (const v of vaults) {
      map[v.id] = v.isDefault ? resolveLocalizedText(NOTES_COPY.defaultVaultLabel, locale) : v.label
    }
    return map
  }, [vaults, locale])

  const fetchVaults = useCallback(
    async (opts?: { force?: boolean }): Promise<void> => {
      await ensureNotesVaults(ctx, {
        metaRev: metaRevRef.current,
        sourcesKey: sourcesKeyRef.current,
        force: opts?.force === true,
      })
    },
    [ctx],
  )

  // Initial Vault list load (+ re-fetch when linked sources doc changes).
  useEffect(() => {
    void fetchVaults()
  }, [fetchVaults, sourcesKey])

  // Fall back cleanly to `'default'` if the active external vault was unlinked.
  useEffect(() => {
    if (!vaultsLoaded || activeVaultId === NOTES_DEFAULT_VAULT_ID) return
    if (vaults.some((v) => v.id === activeVaultId)) return
    clearPersistedVaultId()
    updateParams({
      vault: undefined,
      folder: undefined,
      tag: undefined,
      path: undefined,
    })
  }, [vaults, vaultsLoaded, activeVaultId, clearPersistedVaultId, updateParams])

  const addVault = useCallback(
    async (input: {
      nodeId?: string
      path: string
      label?: string
      autoCommit?: boolean
    }): Promise<NotesVaultInfo> => {
      const cleanNodeId = input.nodeId?.trim()
      const created = (await ctx.callAction('add_vault', {
        path: input.path,
        ...(cleanNodeId !== undefined && cleanNodeId !== '' && cleanNodeId !== 'local'
          ? { nodeId: cleanNodeId }
          : {}),
        ...(input.label !== undefined && input.label.trim() !== ''
          ? { label: input.label.trim() }
          : {}),
        ...(input.autoCommit === true ? { autoCommit: true } : {}),
      })) as NotesVaultInfo
      await fetchVaults({ force: true })
      if (mountedRef.current) {
        ctx.notify(notesVaultLinkedNotice(created.label, locale), 'info')
        selectVault(created.id)
      }
      return created
    },
    [ctx, fetchVaults, locale, mountedRef, selectVault],
  )

  const renameVault = useCallback(
    async (id: string, label: string): Promise<NotesVaultInfo> => {
      const updated = (await ctx.callAction('update_vault', { id, label })) as NotesVaultInfo
      await fetchVaults({ force: true })
      if (mountedRef.current) {
        ctx.notify(notesVaultRenamedNotice(updated.label, locale), 'info')
      }
      return updated
    },
    [ctx, fetchVaults, locale, mountedRef],
  )

  const setVaultAutoCommit = useCallback(
    async (id: string, autoCommit: boolean): Promise<NotesVaultInfo> => {
      const updated = (await ctx.callAction('update_vault', { id, autoCommit })) as NotesVaultInfo
      await fetchVaults({ force: true })
      if (mountedRef.current) {
        ctx.notify(notesVaultAutoCommitNotice(updated.label, updated.autoCommit, locale), 'info')
      }
      return updated
    },
    [ctx, fetchVaults, locale, mountedRef],
  )

  const removeVault = useCallback(
    async (id: string): Promise<void> => {
      const existing = vaultsRef.current.find((v) => v.id === id)
      await ctx.callAction('remove_vault', { id })
      invalidateNotesVaultIndex(id)
      tabStateByVaultRef.current.delete(id)
      if (activeVaultIdRef.current === id) {
        selectVault(NOTES_DEFAULT_VAULT_ID)
      }
      await fetchVaults({ force: true })
      if (mountedRef.current) {
        ctx.notify(notesVaultUnlinkedNotice(existing?.label ?? id, locale), 'info')
      }
    },
    [ctx, fetchVaults, locale, mountedRef, tabStateByVaultRef, activeVaultIdRef, selectVault],
  )

  return {
    vaults,
    vaultsRef,
    vaultLabels,
    activeVaultInfo,
    activeVaultNodeId,
    activeVaultOffline,
    fetchVaults,
    addVault,
    renameVault,
    setVaultAutoCommit,
    removeVault,
  }
}
