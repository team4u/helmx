/**
 * Module-scoped shared SWR cache for `builtin:notes` (`NotesLibraryScreen`):
 * - Shares `vaults` and per-`vaultId` `NotesIndexResult` across all kept-alive
 *   multi-document workspace tabs so opening or switching note tabs renders the
 *   sidebar tree in 0ms without redundant `vaults` / `index` RPCs;
 * - Deduplicates concurrent in-flight requests per vault and invalidates cleanly
 *   on `meta.rev` increments or explicit mutations (create / edit / delete / vault changes);
 * - Holds the one-shot `pendingInitialEditByTabKey` set (plus optional freshly created
 *   `NoteReadResult` seed) so `+ New Note` opens a peer workspace tab directly in edit
 *   mode with title focus without encoding transient edit flags in the URL;
 * - Stored via `Symbol.for(...)` on `globalThis` so separately compiled bundles and test
 *   imports share one store while `resetNotesCacheForTests()` guarantees test isolation.
 */
import type { PluginClientContext } from '@helmx/protocol/browser'
import {
  isNodeOfflineError,
  vaultActionParam,
  type NoteReadResult,
  type NotesIndexResult,
  type NotesVaultInfo,
  type NotesVaultsResult,
} from './models.ts'

export interface CachedVaultIndexEntry {
  readonly data?: NotesIndexResult
  readonly error?: string
  readonly nodeOffline: boolean
  readonly metaRev: number | null
  readonly stale: boolean
  readonly fetchedAt: number
}

export interface CachedVaultsSnapshot {
  readonly vaults: NotesVaultInfo[] | null
  readonly loaded: boolean
  readonly metaRev: number | null
  readonly sourcesKey: string
  readonly stale: boolean
  readonly fetchedAt: number
}

interface NotesSharedCacheStore {
  vaults: NotesVaultInfo[] | null
  vaultsLoaded: boolean
  vaultsMetaRev: number | null
  vaultsSourcesKey: string
  vaultsStale: boolean
  vaultsFetchedAt: number
  vaultsInFlight: Promise<NotesVaultInfo[] | null> | null
  vaultsReqSeq: number
  indexByVault: Map<string, CachedVaultIndexEntry>
  indexInFlightByVault: Map<string, Promise<CachedVaultIndexEntry>>
  indexReqSeqByVault: Map<string, number>
  pendingInitialEditByTabKey: Set<string>
  pendingCreatedNoteByTabKey: Map<string, NoteReadResult>
  lastMetaRev: number | null
  listeners: Set<() => void>
  version: number
}

const NOTES_SHARED_CACHE_KEY = Symbol.for('helmx:builtin:notes:shared-cache')

function createStore(): NotesSharedCacheStore {
  return {
    vaults: null,
    vaultsLoaded: false,
    vaultsMetaRev: null,
    vaultsSourcesKey: '',
    vaultsStale: true,
    vaultsFetchedAt: 0,
    vaultsInFlight: null,
    vaultsReqSeq: 0,
    indexByVault: new Map(),
    indexInFlightByVault: new Map(),
    indexReqSeqByVault: new Map(),
    pendingInitialEditByTabKey: new Set(),
    pendingCreatedNoteByTabKey: new Map(),
    lastMetaRev: null,
    listeners: new Set(),
    version: 0,
  }
}

function getStore(): NotesSharedCacheStore {
  const g = globalThis as Record<PropertyKey, unknown>
  let store = g[NOTES_SHARED_CACHE_KEY] as NotesSharedCacheStore | undefined
  if (store === undefined) {
    store = createStore()
    g[NOTES_SHARED_CACHE_KEY] = store
  }
  return store
}

function emit(store: NotesSharedCacheStore): void {
  store.version += 1
  for (const listener of [...store.listeners]) {
    try {
      listener()
    } catch {
      // Never let one subscriber break cache notifications for sibling tabs.
    }
  }
}

export function subscribeNotesCache(listener: () => void): () => void {
  const store = getStore()
  store.listeners.add(listener)
  return () => {
    store.listeners.delete(listener)
  }
}

export function getNotesCacheVersion(): number {
  return getStore().version
}

export function getCachedVaultsSnapshot(): CachedVaultsSnapshot {
  const store = getStore()
  return {
    vaults: store.vaults,
    loaded: store.vaultsLoaded,
    metaRev: store.vaultsMetaRev,
    sourcesKey: store.vaultsSourcesKey,
    stale: store.vaultsStale,
    fetchedAt: store.vaultsFetchedAt,
  }
}

export function getCachedVaultIndex(vaultId: string): CachedVaultIndexEntry | undefined {
  return getStore().indexByVault.get(vaultId)
}

export async function ensureNotesVaults(
  ctx: PluginClientContext,
  options: { metaRev?: number; sourcesKey?: string; force?: boolean } = {},
): Promise<NotesVaultInfo[] | null> {
  const store = getStore()
  const { metaRev, sourcesKey, force = false } = options
  const metaMatches = metaRev === undefined || store.vaultsMetaRev === metaRev
  const sourcesMatch = sourcesKey === undefined || store.vaultsSourcesKey === sourcesKey

  if (!force && store.vaultsLoaded && !store.vaultsStale && metaMatches && sourcesMatch) {
    return store.vaults
  }
  if (!force && store.vaultsInFlight !== null && sourcesMatch) {
    return store.vaultsInFlight
  }

  const reqSeq = (store.vaultsReqSeq += 1)
  let promise: Promise<NotesVaultInfo[] | null> | null = null
  promise = (async (): Promise<NotesVaultInfo[] | null> => {
    try {
      const res = (await ctx.callAction('vaults', {})) as Partial<NotesVaultsResult> | undefined
      if (reqSeq !== store.vaultsReqSeq) return store.vaults
      if (res !== undefined && Array.isArray(res.vaults) && res.vaults.length > 0) {
        store.vaults = res.vaults
        store.vaultsLoaded = true
        store.vaultsMetaRev = metaRev ?? store.vaultsMetaRev
        if (sourcesKey !== undefined) {
          store.vaultsSourcesKey = sourcesKey
        }
        store.vaultsStale = false
        store.vaultsFetchedAt = Date.now()
        emit(store)
      }
      return store.vaults
    } catch {
      // Gracefully keep doc-derived fallback when running in isolated harnesses without `vaults` mock.
      return store.vaults
    } finally {
      if (store.vaultsInFlight === promise) {
        store.vaultsInFlight = null
      }
    }
  })()

  store.vaultsInFlight = promise
  return promise
}

export async function ensureNotesVaultIndex(
  ctx: PluginClientContext,
  vaultId: string,
  options: { metaRev?: number; force?: boolean } = {},
): Promise<CachedVaultIndexEntry> {
  const store = getStore()
  const { metaRev, force = false } = options
  const existing = store.indexByVault.get(vaultId)
  const metaMatches = metaRev === undefined || existing?.metaRev === metaRev

  if (!force && existing?.data !== undefined && !existing.stale && metaMatches) {
    return existing
  }
  if (!force) {
    const inFlight = store.indexInFlightByVault.get(vaultId)
    if (inFlight !== undefined) {
      return inFlight
    }
  }

  const reqSeq = (store.indexReqSeqByVault.get(vaultId) ?? 0) + 1
  store.indexReqSeqByVault.set(vaultId, reqSeq)

  let promise: Promise<CachedVaultIndexEntry> | null = null
  promise = (async (): Promise<CachedVaultIndexEntry> => {
    try {
      const res = (await ctx.callAction(
        'index',
        vaultActionParam(vaultId),
      )) as NotesIndexResult
      if (store.indexReqSeqByVault.get(vaultId) !== reqSeq) {
        return (
          store.indexByVault.get(vaultId) ?? {
            data: res,
            error: undefined,
            nodeOffline: false,
            metaRev: metaRev ?? null,
            stale: false,
            fetchedAt: Date.now(),
          }
        )
      }
      const next: CachedVaultIndexEntry = {
        data: res,
        error: undefined,
        nodeOffline: false,
        metaRev: metaRev ?? null,
        stale: false,
        fetchedAt: Date.now(),
      }
      store.indexByVault.set(vaultId, next)
      emit(store)
      return next
    } catch (err) {
      const prev = store.indexByVault.get(vaultId)
      const msg = err instanceof Error ? err.message : String(err)
      const next: CachedVaultIndexEntry = {
        ...(prev?.data !== undefined ? { data: prev.data } : {}),
        error: msg,
        nodeOffline: isNodeOfflineError(err),
        metaRev: metaRev ?? prev?.metaRev ?? null,
        stale: true,
        fetchedAt: Date.now(),
      }
      if (store.indexReqSeqByVault.get(vaultId) === reqSeq) {
        store.indexByVault.set(vaultId, next)
        emit(store)
      }
      return next
    } finally {
      if (store.indexInFlightByVault.get(vaultId) === promise) {
        store.indexInFlightByVault.delete(vaultId)
      }
    }
  })()

  store.indexInFlightByVault.set(vaultId, promise)
  return promise
}

export function invalidateNotesCacheForMetaRev(metaRev: number): boolean {
  const store = getStore()
  if (store.lastMetaRev === null) {
    store.lastMetaRev = metaRev
    return false
  }
  if (metaRev === store.lastMetaRev) return false
  store.lastMetaRev = metaRev
  store.vaultsStale = true
  for (const [vaultId, entry] of store.indexByVault.entries()) {
    if (!entry.stale) {
      store.indexByVault.set(vaultId, { ...entry, stale: true })
    }
  }
  return true
}

export function invalidateNotesVaultIndex(vaultId?: string): void {
  const store = getStore()
  if (vaultId !== undefined) {
    const entry = store.indexByVault.get(vaultId)
    if (entry !== undefined && !entry.stale) {
      store.indexByVault.set(vaultId, { ...entry, stale: true })
    }
    return
  }
  for (const [id, entry] of store.indexByVault.entries()) {
    if (!entry.stale) {
      store.indexByVault.set(id, { ...entry, stale: true })
    }
  }
}

export function invalidateNotesVaults(): void {
  const store = getStore()
  store.vaultsStale = true
}

export function clearNotesVaultIndexOfflineState(vaultId: string): void {
  const store = getStore()
  const entry = store.indexByVault.get(vaultId)
  if (entry === undefined || (!entry.nodeOffline && entry.error === undefined)) return
  store.indexByVault.set(vaultId, {
    ...entry,
    nodeOffline: false,
    error: undefined,
    stale: true,
  })
  emit(store)
}

export function markPendingInitialEdit(tabKey: string, seedNote?: NoteReadResult): void {
  if (tabKey === '') return
  const store = getStore()
  store.pendingInitialEditByTabKey.add(tabKey)
  if (seedNote !== undefined) {
    store.pendingCreatedNoteByTabKey.set(tabKey, seedNote)
  }
}

export function hasPendingInitialEdit(tabKey: string): boolean {
  if (tabKey === '') return false
  return getStore().pendingInitialEditByTabKey.has(tabKey)
}

export function consumePendingInitialEdit(tabKey: string): {
  shouldEdit: boolean
  seedNote?: NoteReadResult
} {
  if (tabKey === '') return { shouldEdit: false }
  const store = getStore()
  const shouldEdit = store.pendingInitialEditByTabKey.delete(tabKey)
  const seedNote = store.pendingCreatedNoteByTabKey.get(tabKey)
  if (seedNote !== undefined) {
    store.pendingCreatedNoteByTabKey.delete(tabKey)
  }
  return seedNote !== undefined ? { shouldEdit, seedNote } : { shouldEdit }
}

export function resetNotesCacheForTests(): void {
  const store = getStore()
  store.vaults = null
  store.vaultsLoaded = false
  store.vaultsMetaRev = null
  store.vaultsSourcesKey = ''
  store.vaultsStale = true
  store.vaultsFetchedAt = 0
  store.vaultsInFlight = null
  store.vaultsReqSeq += 1
  store.indexByVault.clear()
  store.indexInFlightByVault.clear()
  for (const [vaultId, seq] of store.indexReqSeqByVault.entries()) {
    store.indexReqSeqByVault.set(vaultId, seq + 1)
  }
  store.pendingInitialEditByTabKey.clear()
  store.pendingCreatedNoteByTabKey.clear()
  store.lastMetaRev = null
  emit(store)
}
