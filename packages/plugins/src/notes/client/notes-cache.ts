/**
 * Module-scoped shared SWR cache for `builtin:notes` (`NotesLibraryScreen`),
 * stored on `globalThis` via `Symbol.for(...)` so multi-doc tabs share vaults & index in 0ms.
 */
import type { PluginClientContext } from '@helmx/protocol/browser'
import type { NoteViewportSnapshot } from './viewport-anchor.ts'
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

interface PendingTabSeed {
  shouldEdit: boolean
  seedNote?: NoteReadResult
  draftContent?: string
  initialFocus?: 'title' | 'body' | null
  viewportSnapshot?: NoteViewportSnapshot | null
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
  pendingSeedByTabKey: Map<string, PendingTabSeed>
  lastMetaRev: number | null
  listeners: Set<() => void>
  version: number
}

const NOTES_SHARED_CACHE_KEY = Symbol.for('helmx:builtin:notes:shared-cache')

function getStore(): NotesSharedCacheStore {
  const g = globalThis as Record<PropertyKey, unknown>
  return (g[NOTES_SHARED_CACHE_KEY] ??= {
    vaults: null, vaultsLoaded: false, vaultsMetaRev: null, vaultsSourcesKey: '', vaultsStale: true,
    vaultsFetchedAt: 0, vaultsInFlight: null, vaultsReqSeq: 0,
    indexByVault: new Map(), indexInFlightByVault: new Map(), indexReqSeqByVault: new Map(),
    pendingSeedByTabKey: new Map(), lastMetaRev: null, listeners: new Set(), version: 0,
  } satisfies NotesSharedCacheStore) as NotesSharedCacheStore
}

function emit(store: NotesSharedCacheStore): void {
  store.version += 1
  for (const listener of [...store.listeners]) { try { listener() } catch {} }
}

export function subscribeNotesCache(listener: () => void): () => void {
  const store = getStore()
  store.listeners.add(listener)
  return () => { store.listeners.delete(listener) }
}

export const getNotesCacheVersion = (): number => getStore().version
export const getCachedVaultIndex = (vaultId: string): CachedVaultIndexEntry | undefined => getStore().indexByVault.get(vaultId)
export function getCachedVaultsSnapshot(): CachedVaultsSnapshot {
  const s = getStore()
  return { vaults: s.vaults, loaded: s.vaultsLoaded, metaRev: s.vaultsMetaRev, sourcesKey: s.vaultsSourcesKey, stale: s.vaultsStale, fetchedAt: s.vaultsFetchedAt }
}

export async function ensureNotesVaults(
  ctx: PluginClientContext,
  options: { metaRev?: number; sourcesKey?: string; force?: boolean } = {},
): Promise<NotesVaultInfo[] | null> {
  const store = getStore()
  const { metaRev, sourcesKey, force = false } = options
  const metaMatches = metaRev === undefined || store.vaultsMetaRev === metaRev
  const sourcesMatch = sourcesKey === undefined || store.vaultsSourcesKey === sourcesKey
  if (!force && store.vaultsLoaded && !store.vaultsStale && metaMatches && sourcesMatch) return store.vaults
  if (!force && store.vaultsInFlight && sourcesMatch) return store.vaultsInFlight

  const reqSeq = (store.vaultsReqSeq += 1)
  let promise: Promise<NotesVaultInfo[] | null> | null = null
  promise = (async (): Promise<NotesVaultInfo[] | null> => {
    try {
      const res = (await ctx.callAction('vaults', {})) as Partial<NotesVaultsResult> | undefined
      if (reqSeq !== store.vaultsReqSeq) return store.vaults
      if (Array.isArray(res?.vaults) && res.vaults.length > 0) {
        store.vaults = res.vaults
        store.vaultsLoaded = true
        store.vaultsMetaRev = metaRev ?? store.vaultsMetaRev
        if (sourcesKey !== undefined) store.vaultsSourcesKey = sourcesKey
        store.vaultsStale = false
        store.vaultsFetchedAt = Date.now()
        emit(store)
      }
      return store.vaults
    } catch {
      return store.vaults
    } finally {
      if (store.vaultsInFlight === promise) store.vaultsInFlight = null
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
  if (!force && existing?.data !== undefined && !existing.stale && (metaRev === undefined || existing.metaRev === metaRev)) return existing
  if (!force) {
    const inFlight = store.indexInFlightByVault.get(vaultId)
    if (inFlight) return inFlight
  }

  const reqSeq = (store.indexReqSeqByVault.get(vaultId) ?? 0) + 1
  store.indexReqSeqByVault.set(vaultId, reqSeq)
  let promise: Promise<CachedVaultIndexEntry> | null = null
  promise = (async (): Promise<CachedVaultIndexEntry> => {
    try {
      const res = (await ctx.callAction('index', vaultActionParam(vaultId))) as NotesIndexResult
      const next: CachedVaultIndexEntry = { data: res, error: undefined, nodeOffline: false, metaRev: metaRev ?? null, stale: false, fetchedAt: Date.now() }
      if (store.indexReqSeqByVault.get(vaultId) !== reqSeq) return store.indexByVault.get(vaultId) ?? next
      store.indexByVault.set(vaultId, next)
      emit(store)
      return next
    } catch (err) {
      const prev = store.indexByVault.get(vaultId)
      const next: CachedVaultIndexEntry = {
        ...(prev?.data !== undefined ? { data: prev.data } : {}),
        error: err instanceof Error ? err.message : String(err),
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
      if (store.indexInFlightByVault.get(vaultId) === promise) store.indexInFlightByVault.delete(vaultId)
    }
  })()
  store.indexInFlightByVault.set(vaultId, promise)
  return promise
}

export function invalidateNotesCacheForMetaRev(metaRev: number): boolean {
  const store = getStore()
  if (store.lastMetaRev === null) { store.lastMetaRev = metaRev; return false }
  if (metaRev === store.lastMetaRev) return false
  store.lastMetaRev = metaRev
  store.vaultsStale = true
  for (const [id, entry] of store.indexByVault.entries()) {
    if (!entry.stale) store.indexByVault.set(id, { ...entry, stale: true })
  }
  return true
}

export function invalidateNotesVaultIndex(vaultId?: string): void {
  const store = getStore()
  const ids = vaultId !== undefined ? [vaultId] : [...store.indexByVault.keys()]
  for (const id of ids) {
    const entry = store.indexByVault.get(id)
    if (entry && !entry.stale) store.indexByVault.set(id, { ...entry, stale: true })
  }
}

export function clearNotesVaultIndexOfflineState(vaultId: string): void {
  const store = getStore()
  const entry = store.indexByVault.get(vaultId)
  if (!entry || (!entry.nodeOffline && entry.error === undefined)) return
  store.indexByVault.set(vaultId, { ...entry, nodeOffline: false, error: undefined, stale: true })
  emit(store)
}

export function markPendingInitialEdit(
  tabKey: string,
  seedNote?: NoteReadResult,
  options?: {
    editing?: boolean
    draftContent?: string
    initialFocus?: 'title' | 'body' | null
    viewportSnapshot?: NoteViewportSnapshot | null
  },
): void {
  if (!tabKey) return
  getStore().pendingSeedByTabKey.set(tabKey, {
    shouldEdit: options?.editing ?? true,
    ...(seedNote !== undefined ? { seedNote } : {}),
    ...(options?.draftContent !== undefined ? { draftContent: options.draftContent } : {}),
    initialFocus: options?.initialFocus !== undefined ? options.initialFocus : 'title',
    ...(options?.viewportSnapshot !== undefined ? { viewportSnapshot: options.viewportSnapshot } : {}),
  })
}

export function consumePendingInitialEdit(tabKey: string): PendingTabSeed {
  if (!tabKey) return { shouldEdit: false }
  const store = getStore()
  const entry = store.pendingSeedByTabKey.get(tabKey)
  if (!entry) return { shouldEdit: false }
  store.pendingSeedByTabKey.delete(tabKey)
  return entry
}

export function resetNotesCacheForTests(): void {
  const s = getStore()
  s.vaults = null; s.vaultsLoaded = false; s.vaultsMetaRev = null; s.vaultsSourcesKey = ''
  s.vaultsStale = true; s.vaultsFetchedAt = 0; s.vaultsInFlight = null; s.vaultsReqSeq += 1
  s.indexByVault.clear(); s.indexInFlightByVault.clear()
  for (const [id, seq] of s.indexReqSeqByVault.entries()) s.indexReqSeqByVault.set(id, seq + 1)
  s.pendingSeedByTabKey.clear(); s.lastMetaRev = null
  emit(s)
}
